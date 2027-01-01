// Kiwoom Securities REST API code module (design 8 section 5.3): every call is a POST with headers api-id (the
// function) and a bearer token issued from the profile's app key and secret key (kept in the vault, reused). The
// api-id decides the effect (connector.yaml); prepare lower-cases it so the rules always see it as written there.
import { saysClose, saysWhichDay } from "../../src/connectors/krx-day.js";
import { INVESTOR_RANKING, INVESTOR_RANKING_SAYS, investorRanking } from "./investors.js";
import { kiwoomRealtime } from "./realtime.js";
import type { ConnectorContext, ConnectorModule, PrepareResult, SoftError } from "../../src/connectors/api.js";
import { everyPart } from "../../src/connectors/broker/every-page.js";
import { brokerToken, dropToken } from "../../src/connectors/broker/token.js";
import { splitPath } from "../../src/connectors/paths.js";
import type { InputField } from "../../src/connectors/schema.js";
import type { TradeDescription } from "../../src/core/trade-describe.js";
import { CAUSES, SonbalError } from "../../src/core/types.js";
import type { CallerRequest, Cause, Envelope, PreparedRequest } from "../../src/core/types.js";
import { asObject, canonicalPath, field, stockCode, tool } from "../../src/connectors/helpers.js";
import { koreanQuote } from "../../src/connectors/stock-name.js";

const ID = "kiwoom";
const TOKEN_ERRORS = new Set([8005, 8031, 8103]);
const KEY_ERRORS = new Set([8001, 8002, 8020, 8030]);
const RATE_LIMITED = new Set([1700, 1701, 1702]);
const ALLOWED_HEADERS = new Set(["api-id", "cont-yn", "next-key"]);
const ORDER_PATH = "/api/dostk/ordr";

/** return_code as a number: an int or a numeric string; undefined when absent. Also a code embedded in return_msg. */
function returnCode(data: unknown): number | undefined {
  const raw = field(data, "return_code");
  const n = typeof raw === "number" ? raw : typeof raw === "string" && /^\s*\d+\s*$/.test(raw) ? Number(raw) : undefined;
  return n;
}
function embedded(data: unknown): number | undefined {
  // As the official SDK reads it: "[8005:..." or "CODE=8005" inside return_msg.
  const m = /\[(\d{3,5}):|CODE=(\d{3,5})/.exec(String(field(data, "return_msg") ?? ""));
  return m ? Number(m[1] ?? m[2]) : undefined;
}

const hostOf = (ctx: ConnectorContext): "mock" | "real" => (ctx.profileHost === "mock" ? "mock" : "real");
const tokenKey = (ctx: ConnectorContext, host: string): string =>
  `token:${host}:${ctx.secretId("app_key") ?? `${ctx.connector}.${ctx.profile}.app_key`}`;

/** "20241107083713" (Korea time) -> seconds from now; 24 h when it cannot be read. */
function lifetimeOf(expires: unknown, now: number): number {
  const m = /^(\d{4})(\d{2})(\d{2})(\d{2})(\d{2})(\d{2})$/.exec(String(expires ?? ""));
  if (!m) return 86_400;
  const at = Date.UTC(+m[1]!, +m[2]! - 1, +m[3]!, +m[4]! - 9, +m[5]!, +m[6]!);
  return Math.max(0, Math.floor((at - now) / 1000));
}

async function issue(ctx: ConnectorContext, host: string): Promise<{ token: string; lifetimeS: number }> {
  const env = await ctx.fetch({
    method: "POST", host, path: "/oauth2/token",
    headers: { "content-type": "application/json;charset=UTF-8" },
    body: JSON.stringify({ grant_type: "client_credentials", appkey: ctx.secret("app_key"), secretkey: ctx.secret("secret_key") }),
    register: ["token"], cacheTtl: 0,
  });
  const token = field(env.data, "token");
  const code = returnCode(env.data);
  if (!env.ok || typeof token !== "string" || token === "" || (code !== undefined && code !== 0)) {
    const keyError = code !== undefined && KEY_ERRORS.has(code);
    const cause: Cause = keyError ? "not_configured" : (CAUSES as readonly string[]).includes(String(env.cause)) ? (env.cause as Cause) : "upstream_error";
    throw new SonbalError(cause, `kiwoom: token issuance failed${code !== undefined ? ` (${code} ${String(field(env.data, "return_msg") ?? "")})` : typeof env.error === "string" ? ` (${env.error})` : ""}`.trimEnd(), {
      ...(keyError ? { next_steps: [`secret_request("kiwoom") to enter the app key and secret key again (a real key does not work on the mock host and the other way round).`] } : {}),
    });
  }
  return { token, lifetimeS: lifetimeOf(field(env.data, "expires_dt"), ctx.now()) };
}

async function prepare(req: CallerRequest, ctx: ConnectorContext): Promise<PrepareResult> {
  const split = splitPath(req.path, req.params);
  if (/%(?:2f|5c)/i.test(split.path)) throw new SonbalError("bad_request", `kiwoom: the path must not contain an encoded "/" or "\\"; nothing was sent.`);
  const c = canonicalPath(split.path);
  if (c.startsWith("/oauth2/") || c.endsWith("/websocket")) {
    throw new SonbalError("bad_request", `kiwoom: ${split.path} is used by the connector itself (tokens, WebSocket) and cannot be called. Nothing was sent.`);
  }
  if (!split.path.startsWith("/api/")) throw new SonbalError("bad_request", "kiwoom: path must start with /api/ (e.g. /api/dostk/stkinfo).");
  const headers: Record<string, string> = {};
  for (const [k, v] of Object.entries(req.headers ?? {})) {
    if (!ALLOWED_HEADERS.has(k.toLowerCase())) throw new SonbalError("bad_request", `kiwoom: header "${k}" is not allowed (allowed: api-id, cont-yn, next-key).`);
    headers[k.toLowerCase()] = String(v);
  }
  const apiId = (headers["api-id"] ?? "").trim().toLowerCase();
  if (!/^[a-z]{2,4}\d{5}$/.test(apiId)) throw new SonbalError("bad_request", "kiwoom: headers.api-id is required (e.g. ka10001 for stock basic info).");
  let body: Record<string, unknown> = Object.fromEntries(split.params);
  if (req.body !== undefined && req.body !== null) {
    if (typeof req.body !== "object" || Array.isArray(req.body)) throw new SonbalError("bad_request", "kiwoom: body must be a JSON object.");
    body = { ...body, ...(req.body as Record<string, unknown>) };
  }
  const host = hostOf(ctx);
  const key = tokenKey(ctx, host);
  const token = await brokerToken(ctx, key, () => issue(ctx, host));
  const out: Record<string, string> = {
    "content-type": "application/json;charset=UTF-8", authorization: `Bearer ${token}`, "api-id": apiId,
    ...(headers["cont-yn"] ? { "cont-yn": headers["cont-yn"] } : {}), ...(headers["next-key"] ? { "next-key": headers["next-key"] } : {}),
  };
  const shown: Record<string, string> = { "api-id": apiId, ...Object.fromEntries(Object.entries(body).map(([k, v]) => [k, String(v)])) };
  const own = /^\/api\/[^/]+\/(acnt|ordr|crdordr|exchange)$/.test(c);
  return {
    method: "POST", host, path: split.path, query: [], headers: out, shown, body: JSON.stringify(body),
    meta: { tokenKey: key, host, profile: ctx.profile, apiId }, ...(own ? { cacheTtl: 0 } : {}),
  };
}

function softError(data: unknown): string | SoftError | undefined {
  const code = returnCode(data);
  if (code === undefined || code === 0) return undefined;
  const inner = embedded(data);
  const msg = `kiwoom ${code}: ${String(field(data, "return_msg") ?? "")}`.trimEnd();
  if (RATE_LIMITED.has(code) || (inner !== undefined && RATE_LIMITED.has(inner))) return { message: msg, cause: "rate_limited", retry_in_s: 1 };
  if (KEY_ERRORS.has(code) || (inner !== undefined && KEY_ERRORS.has(inner))) return { message: msg, cause: "not_configured", next_steps: [`secret_request("kiwoom") to enter the keys again.`] };
  return { message: msg };
}

const isTokenError = (data: unknown): boolean => {
  const code = returnCode(data);
  const inner = embedded(data);
  return (code !== undefined && TOKEN_ERRORS.has(code)) || (inner !== undefined && TOKEN_ERRORS.has(inner));
};

// ---- tools ------------------------------------------------------------------------------------------------------

type Params = Record<string, unknown>;
type Handler = (a: Params, ctx: ConnectorContext) => Promise<Envelope>;
const badArg = (m: string): SonbalError => new SonbalError("bad_request", `kiwoom: ${m}`);

const code6 = stockCode(ID);
const whole = (name: string, v: unknown): string => {
  const n = Number(v);
  if (!Number.isInteger(n) || n < 0 || n > 1e10) throw badArg(`${name} must be a whole number`);
  return String(n);
};
const VENUE: InputField = { type: "string", enum: ["KRX", "NXT", "SOR"], description: "Exchange: KRX (default), NXT, or SOR (smart routing)." };

const quote: Handler = koreanQuote("Kiwoom", (d) => asObject(d).cur_prc, async (a, ctx) => {
  const suffix = { KRX: "", NXT: "_NX", SOR: "_AL" }[String(a.venue ?? "KRX")] ?? "";
  const env = await saysWhichDay(await ctx.get(ID, "/api/dostk/stkinfo", { headers: { "api-id": "ka10001" }, params: { stk_cd: code6(a.symbol) + suffix } }), ctx, suffix === "");
  const d = asObject(env.data);
  return suffix === "" ? saysClose(env, ctx, { code: code6(a.symbol), price: Math.abs(Number(d.cur_prc)), base: Number(d.base_pric) }) : env;
});
/** An account's list to its end: Kiwoom says in the headers cont-yn and next-key that more follows. */
const account = (ctx: ConnectorContext, list: string, o: { headers: Record<string, string>; params: Record<string, unknown> }): Promise<Envelope> =>
  everyPart<string>(list, (key) => ctx.get(ID, "/api/dostk/acnt", key === undefined ? o : { ...o, headers: { ...o.headers, "cont-yn": "Y", "next-key": key } }), (env) => {
    const up = asObject(env.upstream);
    return up["cont-yn"] === "Y" && up["next-key"] ? String(up["next-key"]) : undefined;
  });
const balance: Handler = (a, ctx) => account(ctx, "acnt_evlt_remn_indv_tot", { headers: { "api-id": "kt00018" }, params: { qry_tp: "1", dmst_stex_tp: String(a.venue ?? "KRX") === "NXT" ? "NXT" : "KRX" } });
const orderStatus: Handler = (a, ctx) => account(ctx, "oso", {
  headers: { "api-id": "ka10075" },
  params: { all_stk_tp: a.symbol ? "1" : "0", trde_tp: "0", stk_cd: a.symbol ? code6(a.symbol) : "", stex_tp: "0" },
});
const placeOrder: Handler = (a, ctx) => {
  const limit = a.order_type === "limit";
  if (limit && a.price === undefined) throw badArg("a limit order needs price (KRW)");
  if (!limit && a.price !== undefined) throw badArg("price applies to limit orders only");
  if (Number(a.quantity) <= 0) throw badArg("quantity must be at least 1");
  return ctx.send(ID, ORDER_PATH, "POST", {
    headers: { "api-id": a.side === "sell" ? "kt10001" : "kt10000" },
    body: { dmst_stex_tp: String(a.venue ?? "KRX"), stk_cd: code6(a.symbol), ord_qty: whole("quantity", a.quantity), ord_uv: limit ? whole("price", a.price) : "", trde_tp: limit ? "0" : "3", cond_uv: "" },
  });
};
const cancelOrder: Handler = (a, ctx) => {
  const no = String(a.order_no).trim();
  if (!/^\d{1,10}$/.test(no)) throw badArg("order_no must be the order number from the order answer (ord_no)");
  return ctx.send(ID, ORDER_PATH, "POST", {
    headers: { "api-id": "kt10003" },
    body: { dmst_stex_tp: String(a.venue ?? "KRX"), orig_ord_no: no, stk_cd: code6(a.symbol), cncl_qty: a.quantity === undefined ? "0" : whole("quantity", a.quantity) },
  });
};

async function describeTrade(_req: CallerRequest, prepared: PreparedRequest): Promise<TradeDescription> {
  const b = JSON.parse(String(prepared.body ?? "{}")) as Record<string, string>;
  const id = String(prepared.meta.apiId);
  const where = `Kiwoom (profile ${String(prepared.meta.profile)})`;
  if (id === "kt10000" || id === "kt10001") {
    const side = id === "kt10001" ? "Sell" : "Buy";
    const market = b.trde_tp === "3";
    const amount = market ? undefined : Number(b.ord_qty) * Number(b.ord_uv);
    return {
      kind: "order", summary: `${side} ${b.ord_qty} shares of ${b.stk_cd} ${market ? "at market" : `at ${b.ord_uv} KRW`} on ${b.dmst_stex_tp}, ${where}`,
      ...(amount !== undefined && Number.isFinite(amount) ? { amount: { value: amount, currency: "KRW" } } : {}),
      covered: ["stk_cd", "ord_qty", "ord_uv", "trde_tp", "dmst_stex_tp"],
    };
  }
  if (id === "kt10003") return { kind: "cancel", summary: `Cancel ${b.cncl_qty === "0" ? "all remaining shares" : `${b.cncl_qty} shares`} of order ${b.orig_ord_no} (${b.stk_cd}), ${where}`, covered: ["orig_ord_no", "stk_cd", "cncl_qty"] };
  return { kind: id === "ust31302" ? "transfer" : "other", summary: `${id} ${prepared.path}, ${where}` };
}

export const kiwoom: ConnectorModule = {
  realtime: kiwoomRealtime((ctx) => { const host = hostOf(ctx); return brokerToken(ctx, tokenKey(ctx, host), () => issue(ctx, host)); }),
  prepare,
  softError,
  describeTrade,
  orderLookupHint: () => `kiwoom_order_status lists the open orders; check it before ordering again.`,
  async refresh(p: PreparedRequest, ctx: ConnectorContext): Promise<PreparedRequest> {
    const token = await brokerToken(ctx, String(p.meta.tokenKey), () => issue(ctx, String(p.meta.host)));
    return { ...p, headers: { ...p.headers, authorization: `Bearer ${token}` } };
  },
  async retryHint(prepared, _res, data, ctx) {
    if (!isTokenError(data)) return false;
    await dropToken(ctx, String(prepared.meta.tokenKey), prepared.headers.authorization?.replace(/^Bearer /, ""));
    return true;
  },
  upstreamMeta(res) {
    const yn = res.headers.get("cont-yn");
    const key = res.headers.get("next-key");
    return { ...(yn ? { "cont-yn": yn } : {}), ...(key ? { "next-key": key } : {}), ...(yn === "Y" ? { more_follows: "Kiwoom has more rows: the same call again with headers cont-yn Y and next-key as given here" } : {}) };
  },
  tools: {
    quote: tool({ symbol: { type: "string", required: true, description: "6-digit stock code, or the company's name." }, venue: VENUE }, "Basic info and current price of a domestic stock (ka10001).", quote),
    investor_ranking: tool(INVESTOR_RANKING, INVESTOR_RANKING_SAYS, investorRanking),
    balance: tool({ venue: { type: "string", enum: ["KRX", "NXT"], description: "Whose price values the shares: KRX (default) or NXT." } }, "Account evaluation and positions (kt00018) of the account the profile's app key belongs to. Never places orders.", balance),
    order_status: tool({ symbol: { type: "string", description: "Only this stock (6-digit code)." } }, "Open (unfilled) orders of the profile's account (ka10075). Check it after an unclear order before ordering again.", orderStatus),
    order: tool({
      side: { type: "string", enum: ["buy", "sell"], required: true }, symbol: { type: "string", required: true, description: "6-digit stock code, e.g. 005930." },
      quantity: { type: "number", required: true, description: "Number of shares, a whole number." }, order_type: { type: "string", enum: ["limit", "market"], required: true },
      price: { type: "number", description: "KRW; limit orders only." }, venue: VENUE,
    }, "Domestic stock cash order (kt10000 buy, kt10001 sell). On the real host a trade: it waits for the user's approval and is sent once; on the mock host (account=paper) a write without approval.", placeOrder, "trade"),
    cancel: tool({
      order_no: { type: "string", required: true, description: "ord_no from the order answer." }, symbol: { type: "string", required: true, description: "6-digit stock code, e.g. 005930." },
      quantity: { type: "number", description: "Shares to cancel; all remaining when left out." }, venue: VENUE,
    }, "Cancel a domestic stock order (kt10003). A trade on the real host.", cancelOrder, "trade"),
  },
};
