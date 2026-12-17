// DB Securities Open API code module (design 8 section 5.2): every call is a POST of {"In": {...}} with a bearer token
// issued from the profile's app key and secret (form-encoded /oauth2/token, kept in the vault, reused; issuing again
// within 24 h returns the same token, so a rejected token is revoked before a new one is issued). Real and paper
// trading share one address and the app key decides, so orders are trades on every profile.
import { dbsecRealtime } from "./realtime.js";
import type { ConnectorContext, ConnectorModule, PrepareResult, SoftError } from "../../src/connectors/api.js";
import { brokerToken, dropToken } from "../../src/connectors/broker/token.js";
import { validateInput } from "../../src/connectors/input.js";
import { splitPath } from "../../src/connectors/paths.js";
import type { InputField } from "../../src/connectors/schema.js";
import type { TradeDescription } from "../../src/core/trade-describe.js";
import { CAUSES, SonbalError } from "../../src/core/types.js";
import type { CallerRequest, Cause, Effect, Envelope, PreparedRequest } from "../../src/core/types.js";

const ID = "dbsec";
const OK = "00000";
const TOKEN_ERRORS = new Set(["IGW00121", "IGW00122", "IGW00123"]);
const KEY_ERRORS = new Set(["IGW00102", "IGW00103", "IGW00104", "IGW00105", "IGW40342"]);
const RATE_LIMITED = "IGW00201";
const ALLOWED_HEADERS = new Set(["cont_yn", "cont_key"]);
const DEFAULT_LIFETIME_S = 86_400;

const PRICE = "/api/v1/quote/kr-stock/inquiry/price";
const BALANCE = "/api/v1/trading/kr-stock/inquiry/balance";
const FILLS = "/api/v1/trading/kr-stock/inquiry/transaction-history";
const ORDER = "/api/v1/trading/kr-stock/order";
const CANCEL = "/api/v1/trading/kr-stock/order-cancel";

const field = (data: unknown, name: string): unknown =>
  data !== null && typeof data === "object" ? (data as Record<string, unknown>)[name] : undefined;

/** Lower-case, percent-decoded, dot segments resolved: the path as the server could read it. */
function canonicalPath(path: string): string {
  let p = path;
  try { p = decodeURIComponent(path); } catch { /* keep raw */ }
  const out: string[] = [];
  for (const raw of p.toLowerCase().split(/[/\\]/)) {
    const s = raw.split(";", 1)[0]!;
    if (s === "" || s === ".") continue;
    if (s === "..") out.pop(); else out.push(s);
  }
  return "/" + out.join("/");
}

const isInternal = (path: string): boolean => {
  const c = canonicalPath(path);
  return c.startsWith("/oauth2/") || c.startsWith("/api/v1/websocket/");
};

const hostOf = (ctx: ConnectorContext): "paper" | "real" => (ctx.profileHost === "paper" ? "paper" : "real");
const tokenKey = (ctx: ConnectorContext, host: string): string =>
  `token:${host}:${ctx.secretId("app_key") ?? `${ctx.connector}.${ctx.profile}.app_key`}`;

/**
 * A form body whose secret placeholders stay as they are: the pipeline puts the real values in, form-encoded
 * (URLSearchParams would encode the placeholder itself, which would then never be replaced).
 */
function form(plain: Record<string, string>, secrets: Record<string, string>): string {
  return [...Object.entries(plain).map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(v)}`),
    ...Object.entries(secrets).map(([k, placeholder]) => `${encodeURIComponent(k)}=${placeholder}`)].join("&");
}

async function issue(ctx: ConnectorContext, host: string): Promise<{ token: string; lifetimeS: number }> {
  const body = form({ grant_type: "client_credentials", scope: "oob" }, { appkey: ctx.secret("app_key"), appsecretkey: ctx.secret("app_secret") });
  const env = await ctx.fetch({
    method: "POST", host, path: "/oauth2/token",
    headers: { "content-type": "application/x-www-form-urlencoded" }, body, register: ["access_token"], cacheTtl: 0,
  });
  const token = field(env.data, "access_token");
  if (!env.ok || typeof token !== "string" || token === "") {
    const code = String(field(env.data, "rsp_cd") ?? field(env.data, "error_code") ?? "");
    const cause: Cause = KEY_ERRORS.has(code) ? "not_configured" : (CAUSES as readonly string[]).includes(String(env.cause)) ? (env.cause as Cause) : "upstream_error";
    throw new SonbalError(cause, `dbsec: token issuance failed${code ? ` (${code} ${String(field(env.data, "rsp_msg") ?? "")})` : typeof env.error === "string" ? ` (${env.error})` : ""}`.trimEnd(), {
      ...(cause === "not_configured" ? { next_steps: [`secret_request("dbsec") to enter the app key and secret again.`] } : {}),
    });
  }
  const given = Number(field(env.data, "expires_in"));
  return { token, lifetimeS: Number.isFinite(given) && given > 0 ? given : DEFAULT_LIFETIME_S };
}

async function prepare(req: CallerRequest, ctx: ConnectorContext): Promise<PrepareResult> {
  const split = splitPath(req.path, req.params);
  if (/%(?:2f|5c)/i.test(split.path)) throw new SonbalError("bad_request", `dbsec: the path must not contain an encoded "/" or "\\"; nothing was sent.`);
  if (isInternal(split.path)) {
    throw new SonbalError("bad_request", `dbsec: ${split.path} is used by the connector itself (tokens, WebSocket sessions) and cannot be called. Nothing was sent.`);
  }
  if (!split.path.startsWith("/api/v1/")) throw new SonbalError("bad_request", "dbsec: path must start with /api/v1/.");
  const headers: Record<string, string> = {};
  for (const [k, v] of Object.entries(req.headers ?? {})) {
    if (!ALLOWED_HEADERS.has(k.toLowerCase())) throw new SonbalError("bad_request", `dbsec: header "${k}" is not allowed (allowed: cont_yn, cont_key).`);
    headers[k.toLowerCase()] = String(v);
  }
  // The In fields: query params of a get, or the body of a send (with or without the In wrapper).
  let input: Record<string, unknown> = Object.fromEntries(split.params);
  if (req.body !== undefined && req.body !== null) {
    if (typeof req.body !== "object" || Array.isArray(req.body)) throw new SonbalError("bad_request", "dbsec: body must be a JSON object (the In fields).");
    const b = req.body as Record<string, unknown>;
    const inner = Object.keys(b).length === 1 && b.In !== null && typeof b.In === "object" && !Array.isArray(b.In) ? b.In as Record<string, unknown> : b;
    input = { ...input, ...inner };
  }
  const host = hostOf(ctx);
  const key = tokenKey(ctx, host);
  const token = await brokerToken(ctx, key, () => issue(ctx, host));
  const out: Record<string, string> = {
    "content-type": "application/json; charset=utf-8",
    authorization: `Bearer ${token}`,
    cont_yn: headers.cont_yn ?? "N",
    ...(headers.cont_key ? { cont_key: headers.cont_key } : {}),
  };
  const shown: Record<string, string> = Object.fromEntries(Object.entries(input).map(([k, v]) => [k, String(v)]));
  if (headers.cont_key) shown.cont_key = headers.cont_key;
  const own = canonicalPath(split.path).startsWith("/api/v1/trading/");
  return {
    method: "POST", host, path: split.path, query: [], headers: out, shown, body: JSON.stringify({ In: input }),
    meta: { tokenKey: key, host, profile: ctx.profile },
    ...(own ? { cacheTtl: 0 } : {}),
  };
}

function softError(data: unknown): string | SoftError | undefined {
  const code = field(data, "rsp_cd");
  if (code === undefined || code === OK) return undefined;
  const msg = `dbsec ${String(code)}: ${String(field(data, "rsp_msg") ?? "")}`.trimEnd();
  if (code === RATE_LIMITED) return { message: msg, cause: "rate_limited", retry_in_s: 1 };
  if (typeof code === "string" && KEY_ERRORS.has(code)) return { message: msg, cause: "not_configured", next_steps: [`secret_request("dbsec") to enter the app key and secret again.`] };
  return { message: msg };
}

// ---- tools ------------------------------------------------------------------------------------------------------

type Params = Record<string, unknown>;
type Handler = (a: Params, ctx: ConnectorContext) => Promise<Envelope>;
const bad = (error: string): Envelope => ({ ok: false, cause: "bad_request", error });
const badArg = (m: string): SonbalError => new SonbalError("bad_request", `dbsec: ${m}`);

function tool(input: Record<string, InputField>, description: string, run: Handler, effect?: Effect) {
  return {
    description, input, ...(effect !== undefined ? { effect } : {}),
    async handler(args: Params, ctx: ConnectorContext): Promise<Envelope> {
      const v = validateInput(input, args);
      if (!v.ok) return bad(v.errors.join("; "));
      try { return await run(v.value, ctx); } catch (e) {
        if (e instanceof SonbalError && e.cause === "bad_request") return bad(e.message);
        throw e;
      }
    },
  };
}

const code6 = (v: unknown): string => {
  const s = String(v).trim().toUpperCase().replace(/^A(?=\d{6}$)/, "");
  if (!/^[0-9A-Z]{6}$/.test(s)) throw badArg(`symbol must be a 6-character stock code such as 005930 (got "${String(v)}")`);
  return s;
};
const whole = (name: string, v: unknown): string => {
  const n = Number(v);
  if (!Number.isInteger(n) || n <= 0 || n > 1e10) throw badArg(`${name} must be a positive whole number`);
  return String(n);
};

const MARKETS: Record<string, string> = { krx: "J", nxt: "NJ", combined: "UJ" };

const QUOTE_INPUT: Record<string, InputField> = {
  symbol: { type: "string", required: true, description: "6-digit stock code, e.g. 005930." },
  market: { type: "string", enum: ["krx", "nxt", "combined"], description: "Quote of KRX (default), NXT or both combined." },
};
const BALANCE_INPUT: Record<string, InputField> = {};
const STATUS_INPUT: Record<string, InputField> = {
  filled: { type: "string", enum: ["all", "filled", "open"], description: "All orders (default), filled only, or open (cancellable) only." },
};
const ORDER_INPUT: Record<string, InputField> = {
  side: { type: "string", enum: ["buy", "sell"], required: true },
  symbol: { type: "string", required: true, description: "6-digit stock code." },
  quantity: { type: "number", required: true },
  order_type: { type: "string", enum: ["limit", "market"], required: true },
  price: { type: "number", description: "KRW per share; limit orders only." },
};
const CANCEL_INPUT: Record<string, InputField> = {
  order_no: { type: "string", required: true, description: "OrdNo from the order answer." },
  symbol: { type: "string", required: true, description: "Stock code of the order." },
  quantity: { type: "number", required: true, description: "Shares to cancel." },
};

const quote: Handler = (a, ctx) => ctx.get(ID, PRICE, { params: { InputCondMrktDivCode: MARKETS[String(a.market ?? "krx")]!, InputIscd1: code6(a.symbol) } });
const balance: Handler = (_a, ctx) => ctx.get(ID, BALANCE, { params: { QryTpCode0: "0" } });
const orderStatus: Handler = (a, ctx) => ctx.get(ID, FILLS, {
  params: { SorTpYn: "2", ExecYn: { all: "0", filled: "1", open: "2" }[String(a.filled ?? "all")]!, TrdMktCode: "0", BnsTpCode: "0", IsuTpCode: "0", QryTp: "0" },
});
const placeOrder: Handler = (a, ctx) => {
  const limit = a.order_type === "limit";
  if (limit && a.price === undefined) throw badArg("a limit order needs price (KRW)");
  if (!limit && a.price !== undefined) throw badArg("price applies to limit orders only");
  return ctx.send(ID, ORDER, "POST", {
    body: {
      IsuNo: code6(a.symbol), TrchNo: "1", OrdQty: whole("quantity", a.quantity), OrdPrc: limit ? whole("price", a.price) : "0",
      BnsTpCode: a.side === "sell" ? "1" : "2", OrdprcPtnCode: limit ? "00" : "03", MgntrnCode: "000", LoanDt: "00000000", OrdCndiTpCode: "0",
    },
  });
};
const cancelOrder: Handler = (a, ctx) => {
  const no = String(a.order_no).trim();
  if (!/^\d{1,20}$/.test(no)) throw badArg("order_no must be the digits of OrdNo from the order answer");
  return ctx.send(ID, CANCEL, "POST", { body: { OrgOrdNo: no, IsuNo: code6(a.symbol), OrdQty: whole("quantity", a.quantity) } });
};

async function describeTrade(_req: CallerRequest, prepared: PreparedRequest): Promise<TradeDescription> {
  const input = (JSON.parse(String(prepared.body ?? "{}")) as { In?: Record<string, string> }).In ?? {};
  const where = `DB Securities (profile ${String(prepared.meta.profile)})`;
  const path = canonicalPath(prepared.path);
  if (path === ORDER) {
    const side = input.BnsTpCode === "1" ? "Sell" : "Buy";
    const price = input.OrdprcPtnCode === "03" ? "at market" : `at ${input.OrdPrc} KRW`;
    const amount = input.OrdprcPtnCode === "03" ? undefined : Number(input.OrdQty) * Number(input.OrdPrc);
    return {
      kind: "order", summary: `${side} ${input.OrdQty} shares of ${input.IsuNo} ${price} on ${where}`,
      ...(amount !== undefined && Number.isFinite(amount) ? { amount: { value: amount, currency: "KRW" } } : {}),
      covered: ["IsuNo", "OrdQty", "OrdPrc", "BnsTpCode", "OrdprcPtnCode"],
    };
  }
  if (path === CANCEL) return { kind: "cancel", summary: `Cancel ${input.OrdQty} shares of order ${input.OrgOrdNo} (${input.IsuNo}) on ${where}`, covered: ["OrgOrdNo", "IsuNo", "OrdQty"] };
  return { kind: "other", summary: `POST ${prepared.path} on ${where}` };
}

/** Revokes a rejected token (DB returns the same token when asked again within 24 h). Best effort. */
async function revoke(ctx: ConnectorContext, host: string, token: string): Promise<void> {
  const body = form({ token_type_hint: "access_token", token }, { appkey: ctx.secret("app_key"), appsecretkey: ctx.secret("app_secret") });
  try {
    await ctx.fetch({ method: "POST", host, path: "/oauth2/revoke", headers: { "content-type": "application/x-www-form-urlencoded" }, body, cacheTtl: 0 });
  } catch { /* the next issuance says whether it worked */ }
}

export const dbsec: ConnectorModule = {
  realtime: dbsecRealtime((ctx) => { const host = hostOf(ctx); return brokerToken(ctx, tokenKey(ctx, host), () => issue(ctx, host)); }),
  prepare,
  softError,
  describeTrade,
  orderLookupHint: () => `dbsec_order_status (filled="open") lists the orders that are still open; check it before ordering again.`,
  async refresh(p: PreparedRequest, ctx: ConnectorContext): Promise<PreparedRequest> {
    const key = String(p.meta.tokenKey);
    const token = await brokerToken(ctx, key, () => issue(ctx, String(p.meta.host)));
    return { ...p, headers: { ...p.headers, authorization: `Bearer ${token}` } };
  },
  async retryHint(prepared, _res, data, ctx) {
    const code = field(data, "rsp_cd");
    if (typeof code !== "string" || !TOKEN_ERRORS.has(code)) return false;
    const carried = prepared.headers.authorization?.replace(/^Bearer /, "");
    if (await dropToken(ctx, String(prepared.meta.tokenKey), carried) && carried) await revoke(ctx, String(prepared.meta.host), carried);
    return true;
  },
  upstreamMeta(res) {
    const yn = res.headers.get("cont_yn");
    const key = res.headers.get("cont_key");
    return { ...(yn ? { cont_yn: yn } : {}), ...(key ? { cont_key: key } : {}) };
  },
  tools: {
    quote: tool(QUOTE_INPUT, "Current price of a domestic stock (KRX, NXT or combined). Needs the app key but no account.", quote),
    balance: tool(BALANCE_INPUT, "Domestic stock balance and positions of the account the profile's app key belongs to. Never places orders.", balance),
    order_status: tool(STATUS_INPUT, "Today's domestic stock orders and fills of the profile's account; filled=open lists the cancellable ones. Check it after an unclear order before ordering again.", orderStatus),
    order: tool(ORDER_INPUT, "Domestic stock cash order (limit or market) from the profile's account. A trade on every profile (real and paper share one address): it waits for the user's approval and is then sent once, never retried.", placeOrder, "trade"),
    cancel: tool(CANCEL_INPUT, "Cancel shares of a domestic stock order by its OrdNo. A trade: it waits for the user's approval.", cancelOrder, "trade"),
  },
};
