// NH Investment & Securities PLUG Open API code module (design 8 section 5.4): every call is a POST of
// {"Input_0": {...}} with a bearer token. The token is always issued by the brand's real host (the mock hosts issue
// none), with the keys in the query string, and each issuance sends the user a security alert: it is kept in the vault
// and reused, and issued again only on 401 / IGW40043 (never on 429). One app key sees all accounts, so act_no comes
// from the chosen profile's account_no.
import { saysClose, saysWhichDay } from "../../src/connectors/krx-day.js";
import { nhplugRealtime } from "./realtime.js";
import type { ConnectorContext, ConnectorModule, PrepareResult, SoftError } from "../../src/connectors/api.js";
import { everyPart } from "../../src/connectors/broker/every-page.js";
import { brokerToken, dropToken } from "../../src/connectors/broker/token.js";
import { splitPath } from "../../src/connectors/paths.js";
import type { TradeDescription } from "../../src/core/trade-describe.js";
import { CAUSES, SonbalError } from "../../src/core/types.js";
import type { CallerRequest, Cause, Envelope, PreparedRequest } from "../../src/core/types.js";
import { asObject, canonicalPath, field, stockCode, tool } from "../../src/connectors/helpers.js";
import { koreanQuote } from "../../src/connectors/stock-name.js";

const ID = "nhplug";
const DEFAULT_LIFETIME_S = 86_400;
const KEY_ERRORS = new Set(["IGW40031"]);

/** The host a profile calls, and the brand's real host that issues its token. */
function hostsOf(ctx: ConnectorContext): { call: string; auth: string } {
  switch (ctx.profileHost) {
    case "mock": return { call: "mock", auth: "real" };
    case "n2": return { call: "n2", auth: "n2" };
    case "n2mock": return { call: "n2mock", auth: "n2" };
    default: return { call: "real", auth: "real" };
  }
}
const tokenKey = (ctx: ConnectorContext, auth: string): string =>
  `token:${auth}:${ctx.secretId("app_key") ?? `${ctx.connector}.${ctx.profile}.app_key`}`;

const codeOf = (data: unknown): string => String(field(data, "rsp_cd") ?? field(data, "error_code") ?? "");
const messageOf = (data: unknown): string => String(field(data, "rsp_msg") ?? field(data, "error_description") ?? "");

async function issue(ctx: ConnectorContext, auth: string): Promise<{ token: string; lifetimeS: number }> {
  const env = await ctx.fetch({
    method: "POST", host: auth, path: "/oauth2/token",
    query: [["appkey", ctx.secret("app_key")], ["appsecretkey", ctx.secret("app_secret")], ["grant_type", "client_credentials"], ["scope", "oob"]],
    headers: { "content-type": "application/x-www-form-urlencoded" }, register: ["access_token"], cacheTtl: 0,
  });
  const token = field(env.data, "access_token");
  if (!env.ok || typeof token !== "string" || token === "") {
    const code = codeOf(env.data);
    const cause: Cause = KEY_ERRORS.has(code) ? "not_configured" : (CAUSES as readonly string[]).includes(String(env.cause)) ? (env.cause as Cause) : "upstream_error";
    throw new SonbalError(cause, `nhplug: token issuance failed${code ? ` (${code} ${messageOf(env.data)})` : typeof env.error === "string" ? ` (${env.error})` : ""}`.trimEnd(), {
      ...(cause === "not_configured" ? { next_steps: [`secret_request("nhplug") to enter the app key and secret again (Namuh and N2 keys are separate; N2 keys go in profile n2).`] } : {}),
    });
  }
  const given = Number(field(env.data, "expires_in"));
  return { token, lifetimeS: Number.isFinite(given) && given > 0 ? given : DEFAULT_LIFETIME_S };
}

// NH checks JSON types: a double field sent as text fails with IGW40011 ("<field> 길이나 data type을 확인하세요"). get params
// travel as text, so numbers given as numbers stay numbers, and these decimal inputs are sent as numbers when they are
// numeric text on /gbstock/ paths (the overseas doubles). Codes (iem_cd 005930, fc_sec_trd_nat_cd 200) stay text.
const DECIMAL_INPUTS = new Set(["fc_orr_uit_pr", "orr_amt", "fc_stop_orr_bse_pr"]);
const NUMERIC_TEXT = /^-?\d+(?:\.\d+)?$/;

const own = (path: string): boolean => /^\/[^/]+\/(inquiry|order)\//.test(canonicalPath(path));

async function prepare(req: CallerRequest, ctx: ConnectorContext): Promise<PrepareResult> {
  const split = splitPath(req.path, req.params);
  if (/%(?:2f|5c)/i.test(split.path)) throw new SonbalError("bad_request", `nhplug: the path must not contain an encoded "/" or "\\"; nothing was sent.`);
  if (canonicalPath(split.path).startsWith("/oauth2/")) throw new SonbalError("bad_request", `nhplug: ${split.path} is used by the connector itself (tokens) and cannot be called. Nothing was sent.`);
  const headers: Record<string, string> = {};
  for (const [k, v] of Object.entries(req.headers ?? {})) {
    if (k.toLowerCase() !== "cts") throw new SonbalError("bad_request", `nhplug: header "${k}" is not allowed (allowed: cts).`);
    headers.cts = String(v);
  }
  let input: Record<string, unknown> = Object.fromEntries(split.params);
  for (const [k, v] of Object.entries(req.params ?? {})) if (typeof v === "number" && Number.isFinite(v)) input[k] = v;
  if (canonicalPath(split.path).startsWith("/gbstock/")) for (const [k, v] of Object.entries(input)) if (DECIMAL_INPUTS.has(k) && typeof v === "string" && NUMERIC_TEXT.test(v.trim())) input[k] = Number(v);
  if (req.body !== undefined && req.body !== null) {
    if (typeof req.body !== "object" || Array.isArray(req.body)) throw new SonbalError("bad_request", "nhplug: body must be a JSON object (the Input_0 fields).");
    const b = req.body as Record<string, unknown>;
    const inner = Object.keys(b).length === 1 && b.Input_0 !== null && typeof b.Input_0 === "object" && !Array.isArray(b.Input_0) ? b.Input_0 as Record<string, unknown> : b;
    input = { ...input, ...inner };
  }
  if (Object.keys(input).some((k) => k.toLowerCase() === "act_no")) {
    throw new SonbalError("bad_request", "nhplug: pass account=<profile> instead of act_no (the profile's account_no fills it).");
  }
  if (own(split.path)) {
    // Without account, the profile in use (default) fills act_no when it has its own account_no.
    const no = ctx.account.account_no;
    if (req.account === undefined && (no === undefined || no.trim() === "")) {
      throw new SonbalError("bad_request", "nhplug: account=<profile> is required for inquiry and order paths (the profile's account_no fills act_no).", {
        next_steps: ["nhplug_accounts lists the accounts the app key sees; register one as a profile's account_no with secret_request(\"nhplug\", account=<profile>)."],
      });
    }
    if (no === undefined || no.trim() === "") {
      throw new SonbalError("bad_request", `nhplug: profile "${req.account ?? "default"}" has no account_no registered.`, {
        next_steps: [`nhplug_accounts lists the accounts; then secret_request("nhplug", account="${req.account ?? "default"}") with field account_no.`],
      });
    }
    input = { act_no: no.trim(), ...input };
  }
  const { call, auth } = hostsOf(ctx);
  const key = tokenKey(ctx, auth);
  const token = await brokerToken(ctx, key, () => issue(ctx, auth));
  const shown: Record<string, string> = Object.fromEntries(Object.entries(input).filter(([k]) => k !== "act_no").map(([k, v]) => [k, String(v)]));
  return {
    method: "POST", host: call, path: split.path, query: [],
    headers: { "content-type": "application/json; charset=utf-8", authorization: `Bearer ${token}`, ...(headers.cts ? { cts: headers.cts } : {}) },
    shown, body: JSON.stringify({ Input_0: input }),
    meta: { tokenKey: key, auth, profile: ctx.profile },
    ...(own(split.path) ? { cacheTtl: 0 } : {}),
  };
}

const invalidToken = (status: number, data: unknown): boolean =>
  status === 401 || codeOf(data) === "IGW40043" || /유효하지\s*않은\s*token/i.test(messageOf(data));

function softError(data: unknown): string | SoftError | undefined {
  // Success is HTTP 200; errors come with another status (the core reports those). A 200 with a gateway code is rare.
  const code = codeOf(data);
  if (code === "IGW42902") return { message: `nhplug ${code}: ${messageOf(data)}`, cause: "rate_limited", retry_in_s: 1 };
  // "00200 입력정보 오류입니다." came as HTTP 200 without any output, and read as a success (2027-01-01).
  if (code !== "" && !/^0+$/.test(code) && /오류/.test(messageOf(data)) && !Object.keys(asObject(data)).some((k) => /^Output/i.test(k))) return { message: `nhplug ${code}: ${messageOf(data)}` };
  return undefined;
}

// ---- tools ------------------------------------------------------------------------------------------------------

type Params = Record<string, unknown>;
type Handler = (a: Params, ctx: ConnectorContext) => Promise<Envelope>;
const badArg = (m: string): SonbalError => new SonbalError("bad_request", `nhplug: ${m}`);

const code6 = stockCode(ID);
const whole = (name: string, v: unknown): string => {
  const n = Number(v);
  if (!Number.isInteger(n) || n <= 0 || n > 1e10) throw badArg(`${name} must be a positive whole number`);
  return String(n);
};

const quote: Handler = koreanQuote("NH", (d) => asObject(asObject(d).Output_0).stck_prpr, async (a, ctx) => {
  const krx = String(a.market ?? "KRX") === "KRX";
  let env = await saysWhichDay(await ctx.get(ID, "/krstock/quote/v1/currentPrice", { params: { iem_cd: code6(a.symbol), market_cd: String(a.market ?? "KRX") } }), ctx, krx);
  const all = asObject(env.data), d = asObject(all.Output_0), price = Number(d.stck_prpr), base = Number(d.stck_prdy_clpr);
  // NH sends the change without its sign, and the field for the sign empty: 삼성전자 fell 4,600 and read as a rise (2026-12-30).
  if (env.ok && price > 0 && base > 0 && price < base) {
    const fall = (v: unknown): unknown => (typeof v === "number" ? -Math.abs(v) : v);
    env = { ...env, data: { ...all, Output_0: { ...d, prdy_vrss: fall(d.prdy_vrss), prdy_ctrt: fall(d.prdy_ctrt) } }, note: [env.note, "prdy_vrss and prdy_ctrt are negative for a fall: NH sends them without the sign, set here from the close of the day before; in Output_1 the sign 1F is a fall, 1E a rise"].filter(Boolean).join("; ") };
  }
  return krx ? saysClose(env, ctx, { code: code6(a.symbol), price, base, close: Number(d.main_cls_prpr) || undefined }) : env;
});
/** An account's list (Output_1) to its end: NH sends a cts with every answer, and the flag Y when more follows. */
const account = (ctx: ConnectorContext, path: string, params: Record<string, unknown>): Promise<Envelope> =>
  everyPart<string>("Output_1", (cts) => ctx.get(ID, path, { params, ...(cts !== undefined ? { headers: { cts } } : {}) }), (env) => {
    const up = asObject(env.upstream);
    return up.cts_flag === "Y" && up.cts ? String(up.cts) : undefined;
  });
const balance: Handler = (a, ctx) => account(ctx, "/krstock/inquiry/v1/balance", { bnc_bse_cd: "5", ltg_aot_dit_cd: "9", aet_bse: "2", qut_dit_cd: String(a.market ?? "UNT"), aly_qut_cd: a.extended === true ? "2" : "1" });
const accounts: Handler = (_a, ctx) => ctx.get(ID, "/n2/acctinfo", {});
const placeOrder: Handler = (a, ctx) => {
  const limit = a.order_type === "limit";
  if (limit && a.price === undefined) throw badArg("a limit order needs price (KRW)");
  if (!limit && a.price !== undefined) throw badArg("price applies to limit orders only");
  return ctx.send(ID, a.side === "sell" ? "/krstock/order/v1/cashSell" : "/krstock/order/v1/cashBuy", "POST", {
    body: {
      iem_cd: code6(a.symbol), orr_qty: whole("quantity", a.quantity), nmn_pr_tp_cd: limit ? "01" : "05", ...(limit ? { orr_pr: whole("price", a.price) } : {}),
      orr_cnd_dit_cd: "00", ssl_nmn_pr_dit_cd: "00", rmt_mkt_cd: "KRX", sor_mkt_sli_yn: "N",
    },
  });
};

async function describeTrade(_req: CallerRequest, prepared: PreparedRequest): Promise<TradeDescription> {
  const input = (JSON.parse(String(prepared.body ?? "{}")) as { Input_0?: Record<string, string> }).Input_0 ?? {};
  const where = `NH PLUG (profile ${String(prepared.meta.profile)})`;
  const p = canonicalPath(prepared.path);
  if (p.endsWith("/cashbuy") || p.endsWith("/cashsell")) {
    const side = p.endsWith("/cashsell") ? "Sell" : "Buy";
    const market = input.nmn_pr_tp_cd === "05";
    const amount = market ? undefined : Number(input.orr_qty) * Number(input.orr_pr);
    return {
      kind: "order", summary: `${side} ${input.orr_qty} shares of ${input.iem_cd} ${market ? "at market" : `at ${input.orr_pr} KRW`}, ${where}`,
      ...(amount !== undefined && Number.isFinite(amount) ? { amount: { value: amount, currency: "KRW" } } : {}),
      covered: ["iem_cd", "orr_qty", "orr_pr", "nmn_pr_tp_cd"],
    };
  }
  return { kind: p.includes("/cancel") ? "cancel" : "other", summary: `POST ${prepared.path}, ${where}` };
}

export const nhplug: ConnectorModule = {
  realtime: nhplugRealtime((ctx) => { const { auth } = hostsOf(ctx); return brokerToken(ctx, tokenKey(ctx, auth), () => issue(ctx, auth)); }),
  prepare,
  softError,
  describeTrade,
  maskedFields: ["act_no"],
  orderLookupHint: () => `Check the account (nhplug_balance, or the order inquiry path of the asset) before ordering again.`,
  async refresh(p: PreparedRequest, ctx: ConnectorContext): Promise<PreparedRequest> {
    const token = await brokerToken(ctx, String(p.meta.tokenKey), () => issue(ctx, String(p.meta.auth)));
    return { ...p, headers: { ...p.headers, authorization: `Bearer ${token}` } };
  },
  // A request refused for its token was not carried out, so a write may be rebuilt and sent once.
  rejectedForSure: (res, data) => invalidToken(res.status, data),
  async retryHint(prepared, res, data, ctx) {
    if (!invalidToken(res.status, data)) return false;
    await dropToken(ctx, String(prepared.meta.tokenKey), prepared.headers.authorization?.replace(/^Bearer /, ""));
    return true;
  },
  upstreamMeta(res) {
    const cts = res.headers.get("cts");
    const flag = res.headers.get("cts_flag");
    return { ...(cts ? { cts } : {}), ...(flag ? { cts_flag: flag } : {}), ...(flag === "Y" ? { more_follows: "NH has more rows: the same call again with the header cts as given here" } : {}) };
  },
  tools: {
    quote: tool({ symbol: { type: "string", required: true, description: "6-digit stock code, or the company's name." }, market: { type: "string", enum: ["KRX", "NXT", "UNT"], description: "KRX (default), NXT or UNT (combined)." } },
      "Current price of a domestic stock. Needs the app key, no account.", quote),
    balance: tool({ market: { type: "string", enum: ["UNT", "KRX", "NXT"], description: "Whose price values the shares: UNT (default) both exchanges, KRX or NXT alone." }, extended: { type: "boolean", description: "Include extended hours (default regular session)." } },
      "Domestic stock balance of the profile's account (account=<profile>, whose account_no fills act_no). Never places orders.", balance),
    accounts: tool({}, "The accounts the app key sees (number, type, paper or real). Register one as a profile's account_no.", accounts),
    order: tool({
      side: { type: "string", enum: ["buy", "sell"], required: true }, symbol: { type: "string", required: true, description: "6-digit stock code, e.g. 005930." },
      quantity: { type: "number", required: true, description: "Number of shares, a whole number." }, order_type: { type: "string", enum: ["limit", "market"], required: true },
      price: { type: "number", description: "KRW; limit orders only." },
    }, "Domestic stock cash order on KRX from the profile's account. On the real host a trade: it waits for the user's approval and is sent once; on the mock host (account=paper) a write.", placeOrder, "trade"),
  },
};
