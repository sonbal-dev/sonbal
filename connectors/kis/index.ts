// KIS (Korea Investment & Securities) code module: the app key / secret / account of the chosen profile, the access
// token (issued through ctx.fetch, kept in the vault with its expiry, one issuance at a time per app key, one wait
// and retry on the one-per-minute issuance limit), and the account fields (CANO, ACNT_PRDT_CD) filled from the profile.
// Tools: quotes, bars and account inquiries; the domestic cash order, cancel and order status are in orders.ts (trades are described
// for approval and say how to look an unclear order up).
import { withAmounts } from "../../src/core/amounts.js";
import { kisRealtime } from "./realtime.js";
import { annotate, compact, DAY_MS, DOMESTIC_QUOTE, INTERNAL_PATHS, isPaper, KST, PAPER_HOST, type Params, todayKst } from "./common.js";
import { badArg, CANCEL_INPUT, cancelOrder, describeTrade, ORDER_INPUT, orderLookupHint, orderStatus, placeOrder, STATUS_INPUT } from "./orders.js";
import type { ConnectorContext, ConnectorModule, PrepareResult, SoftError } from "../../src/connectors/api.js";
import { splitPath } from "../../src/connectors/paths.js";
import type { InputField } from "../../src/connectors/schema.js";
import { parseDay } from "../../src/core/annotate.js";
import { CAUSES, SonbalError } from "../../src/core/types.js";
import type { CallerRequest, Cause, Envelope, PreparedRequest, QueryPairs } from "../../src/core/types.js";
import { asObject, bad, canonicalPath, field, tool } from "../../src/connectors/helpers.js";

const ALLOWED_HEADERS = new Set(["tr_id", "tr_cont"]);
const TOKEN_ERRORS = new Set(["EGW00121", "EGW00122", "EGW00123"]);   // token invalid, not found, expired
const REUSE_MARGIN_S = 600;               // a token with less than this left is replaced
const DEFAULT_TOKEN_LIFETIME_S = 86_400;
const ISSUANCE_WAIT_MS = 61_000;          // EGW00133: one issuance per minute per app key
const RATE_LIMITED = "EGW00201";          // calls per second exceeded (official limit: 0.05 s apart real, 0.5 s paper)

const tokenKey = (host: string, appKeyId: string): string => `token:${host}:${appKeyId}`;

// Issuances in flight, by kv key: concurrent first calls share one request.
const inflight = new Map<string, Promise<string>>();

/** Test only: forget the issuances in flight (module state would otherwise leak between test cores). */
export function resetKisTokens(): void { inflight.clear(); }

async function issueToken(ctx: ConnectorContext, host: string, key: string): Promise<string> {
  let env: Envelope = { ok: false };
  for (let attempt = 0; attempt < 2; attempt++) {
    env = await ctx.fetch({
      method: "POST", host, path: "/oauth2/tokenP",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ grant_type: "client_credentials", appkey: ctx.secret("app_key"), appsecret: ctx.secret("app_secret") }),
      register: ["access_token"], cacheTtl: 0,
    });
    if (attempt === 0 && !env.ok && field(env.data, "error_code") === "EGW00133") {
      await ctx.sleep(ISSUANCE_WAIT_MS);
      continue;
    }
    break;
  }
  const token = field(env.data, "access_token");
  if (!env.ok || typeof token !== "string" || token === "") {
    const detail = Object.fromEntries(["error_code", "error_description", "msg_cd", "msg1"].filter((k) => field(env.data, k) !== undefined).map((k) => [k, field(env.data, k)]));
    // Still at the one-per-minute limit after the wait: say when it works again.
    const limited = field(env.data, "error_code") === "EGW00133";
    const cause: Cause = limited ? "rate_limited" : (CAUSES as readonly string[]).includes(String(env.cause)) ? (env.cause as Cause) : "upstream_error";
    const retryIn = limited ? ISSUANCE_WAIT_MS / 1000 : typeof env.retry_in_s === "number" ? env.retry_in_s : undefined;
    throw new SonbalError(cause, `kis: token issuance failed${typeof env.error === "string" ? ` (${env.error})` : ""} ${JSON.stringify(detail)}`.trimEnd(), {
      ...(retryIn !== undefined ? { retry_in_s: retryIn } : {}),
      ...(Array.isArray(env.next_steps) ? { next_steps: env.next_steps as string[] } : {}),
    });
  }
  const given = Number(field(env.data, "expires_in"));
  const lifetime = Number.isFinite(given) && given > 0 ? given : DEFAULT_TOKEN_LIFETIME_S;
  // The vault drops the token REUSE_MARGIN_S before it expires, so what ctx.kv.get returns always has enough time left.
  await ctx.kv.set(key, token, { secret: true, expiresAt: ctx.now() + Math.max(0, lifetime - REUSE_MARGIN_S) * 1000 });
  return token;
}

function accessToken(ctx: ConnectorContext, host: string, key: string): Promise<string> {
  const stored = ctx.kv.get(key);
  if (stored) return Promise.resolve(stored);
  const running = inflight.get(key);
  if (running) {
    // A joined issuance runs with its starter's abort signal: when that caller gives up (or its request never got an
    // answer), this call issues its own instead of failing with it. Other failures (keys, the per-minute limit) are shared.
    return running.catch((e: unknown) => {
      if (!(e instanceof SonbalError && e.cause === "unreachable")) throw e;
      return ctx.kv.get(key) ?? startIssuance(ctx, host, key);
    });
  }
  return startIssuance(ctx, host, key);
}

/** One issuance per kv key at a time: a second caller shares the one in flight. */
function startIssuance(ctx: ConnectorContext, host: string, key: string): Promise<string> {
  const running = inflight.get(key);
  if (running) return running;
  const p = issueToken(ctx, host, key).finally(() => inflight.delete(key));
  inflight.set(key, p);
  return p;
}

/** "12345678-01" or "1234567801" -> the 8 + 2 digit parts. */
function splitAccount(value: string): [cano: string, product: string] | undefined {
  const m = /^(\d{8})-?(\d{2})$/.exec(value.trim().replace(/ /g, ""));
  return m ? [m[1]!, m[2]!] : undefined;
}

async function prepare(req: CallerRequest, ctx: ConnectorContext): Promise<PrepareResult> {
  const split = splitPath(req.path, req.params);
  // An encoded separator could make the server read another path than the one checked here.
  if (/%(?:2f|5c)/i.test(split.path)) {
    throw new SonbalError("bad_request", `kis: the path must not contain an encoded "/" or "\\" (%2F, %5C); nothing was sent.`);
  }
  // First, before the token or anything else: a trade on these paths never gets as far as an approval.
  if (INTERNAL_PATHS.has(canonicalPath(split.path))) {
    throw new SonbalError("bad_request", `kis: ${split.path} is used by the connector itself (access tokens, approval keys, hashkey) and cannot be called; caller paths start with /uapi/. Nothing was sent.`);
  }
  if (!split.path.startsWith("/uapi/")) throw new SonbalError("bad_request", "kis: path must start with /uapi/ (the token endpoint is handled by the connector).");

  const headers: Record<string, string> = {};
  for (const [k, v] of Object.entries(req.headers ?? {})) {
    if (!ALLOWED_HEADERS.has(k.toLowerCase())) throw new SonbalError("bad_request", `kis: header "${k}" is not allowed (allowed: tr_cont, tr_id).`);
    headers[k.toLowerCase()] = String(v);
  }
  if (!headers.tr_id) throw new SonbalError("bad_request", "kis: headers.tr_id is required (e.g. FHKST01010100 for the domestic stock price).");

  const own = (k: string): boolean => k.toUpperCase() === "CANO" || k.toUpperCase() === "ACNT_PRDT_CD";
  const fromProfile = "pass account=<profile> instead of CANO/ACNT_PRDT_CD (the profile's account_no fills them)";
  if (split.params.some(([k]) => own(k))) throw new SonbalError("bad_request", `kis: ${fromProfile}.`);

  const method = req.method.toUpperCase();
  const reads = method === "GET" || method === "HEAD";
  let body: Record<string, unknown> | undefined;
  if (req.body !== undefined && req.body !== null) {
    if (reads) throw new SonbalError("bad_request", "kis: GET takes its parameters in the query (params), not in a body.");
    if (typeof req.body !== "object" || Array.isArray(req.body)) throw new SonbalError("bad_request", "kis: body must be a JSON object.");
    body = { ...(req.body as Record<string, unknown>) };
    if (Object.keys(body).some(own)) throw new SonbalError("bad_request", `kis: ${fromProfile}.`);
  }

  // The paper profile (and its family) goes to another host, so the core never lends it the default (real) keys: a
  // paper profile without its own keys ends as not_configured before anything is sent. Real-host profiles share them.
  const host = isPaper(ctx) ? PAPER_HOST : "real";

  let pairs: QueryPairs = split.params;
  if (req.account !== undefined) {
    const no = ctx.account.account_no;
    const parts = no === undefined ? undefined : splitAccount(no);
    if (no === undefined) {
      throw new SonbalError("bad_request", `kis: profile "${req.account}" has no account_no registered.`, {
        next_steps: [`secret_request("kis") registers the account number of a profile (field account_no).`],
      });
    }
    if (!parts) throw new SonbalError("bad_request", `kis: the account_no of profile "${req.account}" must look like 12345678-01 (8 + 2 digits).`);
    if (reads) pairs = [["CANO", parts[0]], ["ACNT_PRDT_CD", parts[1]], ...pairs];
    else body = { CANO: parts[0], ACNT_PRDT_CD: parts[1], ...(body ?? {}) };
  } else if (split.path.includes("/trading/")) {
    throw new SonbalError("bad_request", `kis: account=<profile> is required for /trading/ paths (the profile's account_no is used).`, {
      next_steps: [`Pass account with the name of a registered profile.`],
    });
  }

  const key = tokenKey(host, ctx.secretId("app_key") ?? `${ctx.connector}.${ctx.profile}.app_key`);   // app_key is required, so the id exists
  const token = await accessToken(ctx, host, key);

  const out: Record<string, string> = {
    "content-type": "application/json; charset=utf-8",
    authorization: `Bearer ${token}`,
    appkey: ctx.secret("app_key"),
    appsecret: ctx.secret("app_secret"),
    tr_id: headers.tr_id,
    custtype: ctx.account.customer_type ?? "P",
  };
  const shown: Record<string, string> = {};
  for (const [k, v] of pairs.filter(([name]) => !own(name))) shown[k] = Object.hasOwn(shown, k) ? `${shown[k]},${v}` : v;
  shown.tr_id = headers.tr_id;
  if (headers.tr_cont) { out.tr_cont = headers.tr_cont; shown.tr_cont = headers.tr_cont; }

  const prepared: PrepareResult = {
    // host, profile and day (Korea time) describe a trade and say where to look an unclear order up.
    method, host, path: split.path, query: pairs, headers: out, shown, meta: { tokenKey: key, host, profile: ctx.profile, day: todayKst(ctx) },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  };
  // Own-account data and anything that is not a plain read must be fresh; the definition's ttl is for market data.
  // A caller's ttl (code only) is honoured for market data alone, never for account or trading inquiries.
  if (split.path.includes("/trading/") || !reads || req.account !== undefined) prepared.cacheTtl = 0;
  else if (req.cacheTtl !== undefined && split.path.includes("/quotations/")) prepared.cacheTtl = req.cacheTtl;
  return prepared;
}

// ---- tools --------------------------------------------------------------------------------------------------------
// Inquiries (GET), and the cash order and cancel tools, which are trades on the real host (they wait for approval).



const minusDays = (day: string, n: number): string => new Date(Date.parse(`${day}T00:00:00Z`) - n * DAY_MS).toISOString().slice(0, 10);

const EXCHANGE = { type: "string", default: "NAS", description: "overseas_stock only: NAS, NYS, AMS, HKS, TSE, SHS, SZS, HSX or HNX" } as const;
const MARKETS = ["domestic_stock", "overseas_stock", "domestic_futures", "overseas_futures"] as const;

const QUOTE_UNIT: Record<string, string> = {
  domestic_stock: "KRW; volume in shares",
  overseas_stock: "local currency of the exchange",
  domestic_futures: "index points / KRW per contract terms",
  overseas_futures: "contract price units of the exchange",
};

async function quote(a: Params, ctx: ConnectorContext): Promise<Envelope> {
  const market = String(a.market);
  const symbol = String(a.symbol).trim();
  let env: Envelope;
  if (market === "domestic_stock") {
    env = await ctx.get("kis", DOMESTIC_QUOTE, { headers: { tr_id: "FHKST01010100" }, params: { FID_COND_MRKT_DIV_CODE: "J", FID_INPUT_ISCD: symbol } });
  } else if (market === "overseas_stock") {
    env = await ctx.get("kis", "/uapi/overseas-price/v1/quotations/price", {
      headers: { tr_id: "HHDFS00000300" }, params: { AUTH: "", EXCD: String(a.exchange).toUpperCase(), SYMB: symbol.toUpperCase() },
    });
  } else if (market === "domestic_futures") {
    env = await ctx.get("kis", "/uapi/domestic-futureoption/v1/quotations/inquire-price", {
      headers: { tr_id: "FHMIF10000000" }, params: { FID_COND_MRKT_DIV_CODE: "F", FID_INPUT_ISCD: symbol },
    });
    const d = asObject(env.data);
    if (env.ok && "output1" in d && Object.keys(asObject(d.output1)).length === 0) {
      return {
        ...env, ok: false, cause: "bad_request",
        error: `KIS returned no futures quote for '${symbol}' (output1 empty): check the code format, e.g. A01612 = KOSPI200 futures 2026-12`,
        next_steps: ["The old 101W12 style code returns nothing; use the A01612 style code."],
      };
    }
  } else {
    env = await ctx.get("kis", "/uapi/overseas-futureoption/v1/quotations/inquire-price", {
      headers: { tr_id: "HHDFC55010000" }, params: { SRS_CD: symbol.toUpperCase() },
    });
  }
  if (market === "domestic_stock" && env.ok) env = { ...env, data: withAmounts(env.data, KRW_NAMES) };
  return annotate(env, { asOf: { note: "real-time snapshot at retrieved_at (KIS may delay overseas quotes)" }, frequency: "snapshot", unit: QUOTE_UNIT[market]! });
}

const QUOTE_INPUT: Record<string, InputField> = {
  symbol: { type: "string", required: true, description: "domestic_stock: 6-digit code (005930). overseas_stock: ticker. domestic_futures: KRX futures code (A01612 = KOSPI200 futures Dec 2026; the old 101W12 style returns nothing). overseas_futures: series code (ESZ26)" },
  market: { type: "string", enum: MARKETS, default: "domestic_stock", description: "domestic_stock: Korean stocks and ETFs. overseas_stock: foreign stocks (US ones too). domestic_futures: KRX futures. overseas_futures: foreign futures." },
  exchange: EXCHANGE,
};

const RANKING_INPUT: Record<string, InputField> = {
  by: { type: "string", enum: ["market_cap", "traded_value", "volume", "gainers", "losers"], default: "market_cap", description: "market_cap (시가총액), traded_value (거래대금), volume (거래량), gainers (상승률), losers (하락률)" },
  market: { type: "string", enum: ["kospi", "kosdaq", "all"], default: "kospi", description: "kospi (코스피), kosdaq (코스닥) or both together" },
  limit: { type: "integer", default: 10, description: "How many, 1 to 30 (KIS gives no more)." },
};

/** Amounts said in words beside their number, with the unit KIS gives them in. */
const KRW_NAMES = { market_cap_eok: 1e8, traded_value: 1, hts_avls: 1e8, acml_tr_pbmn: 1 };

/** How many days back a closing ranking is looked for: a long holiday, and the day the public data come after. */
const CLOSE_DAYS_BACK = 10;
const emptied = "KIS empties its rankings before the market opens (from about 05:00 Korean time)";

/** The ranking at the last close the public data portal has: what is left when KIS has emptied its own for the coming day. */
async function closingRanking(by: string, market: string, limit: number, ctx: ConnectorContext): Promise<Envelope | undefined> {
  const today = parseDay(todayKst(ctx));
  for (let back = 1; back <= CLOSE_DAYS_BACK; back++) {
    const date = compact(minusDays(today, back));
    if ([0, 6].includes(new Date(`${date.slice(0, 4)}-${date.slice(4, 6)}-${date.slice(6)}T00:00:00Z`).getUTCDay())) continue;
    const env = await ctx.use("datagokr_stock_price", { date, rows: 4000 });
    if (!env.ok) return undefined;
    const items = asObject(asObject(asObject(asObject(env.data).response).body).items).item;
    const rows = (Array.isArray(items) ? items : []).map(asObject).filter((r) => (market === "all" ? r.mrktCtg !== "KONEX" : r.mrktCtg === market.toUpperCase()));
    if (rows.length === 0) continue;
    const of = (r: Record<string, unknown>): number => Number(by === "market_cap" ? r.mrktTotAmt : by === "traded_value" ? r.trPrc : by === "volume" ? r.trqu : r.fltRt);
    rows.sort((x, y) => (by === "losers" ? of(x) - of(y) : of(y) - of(x)));
    const data = rows.slice(0, limit).map((r, i) => ({
      rank: i + 1, code: String(r.srtnCd), name: r.itmsNm, ...(/^\d{5}[^0]$/.test(String(r.srtnCd)) ? { preferred: true } : {}),
      price: Number(r.clpr), change_pct: Number(r.fltRt), volume: Number(r.trqu), market_cap_eok: Math.round(Number(r.mrktTotAmt) / 1e8), traded_value: Number(r.trPrc),
    }));
    return annotate({ ...env, data: withAmounts(data, KRW_NAMES), note: `${emptied}, so this is the ranking at the close of ${date} from the public data portal (금융위원회 주식시세정보) instead: name that source and that day` },
      { asOf: { latest_bar: date, timezone: KST }, frequency: "daily", unit: "price and traded_value in KRW; market_cap_eok in 억원 (10,000 = 1조원); volume in shares; change_pct against the previous close" });
  }
  return undefined;
}

/** The first places of the Korean market, in one shape for the three addresses KIS has for them. */
async function ranking(a: Params, ctx: ConnectorContext): Promise<Envelope> {
  const by = String(a.by), code = { kospi: "0001", kosdaq: "1001", all: "0000" }[String(a.market)]!;
  const limit = Math.max(1, Math.min(Number(a.limit), 30));
  const read = (path: string, tr_id: string, params: Record<string, string>): Promise<Envelope> => ctx.get("kis", path, { headers: { tr_id }, cacheTtl: 30, params });
  const blank = { fid_input_price_1: "", fid_input_price_2: "", fid_vol_cnt: "", fid_trgt_cls_code: "0", fid_trgt_exls_cls_code: "0", fid_div_cls_code: "0", fid_cond_mrkt_div_code: "J", fid_input_iscd: code };
  const env = by === "market_cap" ? await read("/uapi/domestic-stock/v1/ranking/market-cap", "FHPST01740000", { ...blank, fid_cond_scr_div_code: "20174" })
    : by === "gainers" || by === "losers" ? await read("/uapi/domestic-stock/v1/ranking/fluctuation", "FHPST01700000", {
      ...blank, fid_cond_scr_div_code: "20170", fid_rank_sort_cls_code: by === "gainers" ? "0" : "1", fid_input_cnt_1: "0", fid_prc_cls_code: "1", fid_rsfl_rate1: "", fid_rsfl_rate2: "" })
      : await read("/uapi/domestic-stock/v1/quotations/volume-rank", "FHPST01710000", {
        FID_COND_MRKT_DIV_CODE: "J", FID_COND_SCR_DIV_CODE: "20171", FID_INPUT_ISCD: code, FID_DIV_CLS_CODE: "0", FID_BLNG_CLS_CODE: by === "volume" ? "0" : "3",
        FID_TRGT_CLS_CODE: "111111111", FID_TRGT_EXLS_CLS_CODE: "0000000000", FID_INPUT_PRICE_1: "", FID_INPUT_PRICE_2: "", FID_VOL_CNT: "", FID_INPUT_DATE_1: "" });
  if (!env.ok) return env;
  const output = asObject(env.data).output;
  // From about 07:00 the lists are back, but with today's figures, which are all zero until the first trade: a ranking by
  // them is in no order at all. The largest companies are still right; their price is the last close.
  const untraded = Array.isArray(output) && output.length > 0 && output.every((o) => Number(asObject(o).acml_vol) === 0);
  if (!Array.isArray(output) || output.length === 0 || (untraded && by !== "market_cap")) {
    return await closingRanking(by, String(a.market), limit, ctx) ?? {
      ...env, data: [], note: `${emptied} and has none now. Try again after 09:00, or take the last close: datagokr_stock_price({date: "<a trading day before today, YYYYMMDD>", rows: 4000}) or krx_stock_daily({date, market})`,
    };
  }
  const number = (v: unknown): number | undefined => (v === undefined || v === "" || !Number.isFinite(Number(v)) ? undefined : Number(v));
  const data = output.slice(0, limit).map((o) => {
    const r = asObject(o), stock = String(r.mksc_shrn_iscd ?? r.stck_shrn_iscd ?? "");
    const cap = number(r.stck_avls), traded = number(r.acml_tr_pbmn);
    return {
      rank: number(r.data_rank), code: stock, name: r.hts_kor_isnm, ...(/^\d{5}[^0]$/.test(stock) ? { preferred: true } : {}),
      price: number(r.stck_prpr), ...(untraded ? {} : { change_pct: number(r.prdy_ctrt), volume: number(r.acml_vol) }),
      ...(cap !== undefined ? { market_cap_eok: cap } : {}), ...(traded !== undefined && !untraded ? { traded_value: traded } : {}),
    };
  });
  return annotate({ ...env, data: withAmounts(data, KRW_NAMES), note: `${untraded ? "nothing has traded today yet: price and market cap are the last close's" : "today's session, or the last one before the market opens"}${data.some((r) => r.preferred) ? "; preferred: true marks preferred shares (우선주), which many rankings of companies leave out" : ""}${code === "0000" && (by === "volume" || by === "traded_value") ? "; the two markets together include ETFs and ETNs: ask for kospi or kosdaq to have companies only" : ""}` },
    { asOf: { note: "real-time snapshot at retrieved_at" }, frequency: "snapshot", unit: "price and traded_value in KRW; market_cap_eok in 억원 (10,000 = 1조원); volume in shares; change_pct against the previous close" });
}

const PERIOD_NAME: Record<string, string> = { D: "daily", W: "weekly", M: "monthly", Y: "yearly" };
const OVERSEAS_GUBN: Record<string, string> = { D: "0", W: "1", M: "2" };

async function daily(a: Params, ctx: ConnectorContext): Promise<Envelope> {
  const period = String(a.period);
  const market = String(a.market);
  const adjusted = a.adjusted !== false;
  const end = a.end !== undefined ? parseDay(String(a.end)) : todayKst(ctx);
  const start = a.start !== undefined ? parseDay(String(a.start)) : undefined;
  const symbol = String(a.symbol).trim();
  let env: Envelope;
  let latestKey: string;
  let timezone: string;
  let unit: string;
  if (market === "domestic_stock") {
    env = await ctx.get("kis", "/uapi/domestic-stock/v1/quotations/inquire-daily-itemchartprice", {
      headers: { tr_id: "FHKST03010100" }, cacheTtl: 60,
      params: {
        FID_COND_MRKT_DIV_CODE: "J", FID_INPUT_ISCD: symbol, FID_INPUT_DATE_1: compact(start ?? minusDays(end, 140)), FID_INPUT_DATE_2: compact(end),
        FID_PERIOD_DIV_CODE: period, FID_ORG_ADJ_PRC: adjusted ? "0" : "1",
      },
    });
    latestKey = "stck_bsop_date"; timezone = KST; unit = "KRW; acml_vol shares";
  } else if (market === "domestic_index") {
    // KRX sector and market indexes (업종): 0001 KOSPI, 1001 KOSDAQ, 2001 KOSPI 200. Index levels have no adjustment.
    env = await ctx.get("kis", "/uapi/domestic-stock/v1/quotations/inquire-daily-indexchartprice", {
      headers: { tr_id: "FHKUP03500100" }, cacheTtl: 60,
      params: {
        FID_COND_MRKT_DIV_CODE: "U", FID_INPUT_ISCD: symbol, FID_INPUT_DATE_1: compact(start ?? minusDays(end, 140)), FID_INPUT_DATE_2: compact(end),
        FID_PERIOD_DIV_CODE: period,
      },
    });
    latestKey = "stck_bsop_date"; timezone = KST; unit = "index points (bstp_nmix_prpr close, _oprc open, _hgpr high, _lwpr low); acml_vol as KIS reports it";
    return annotate(env, { asOf: { latest_bar: latestOf(env, latestKey), timezone }, frequency: PERIOD_NAME[period]!, unit });
  } else {
    const gubn = OVERSEAS_GUBN[period];
    if (gubn === undefined) return bad("overseas daily supports D, W, M (period Y is not available); use period D, W or M, or kis_daily on domestic_stock for yearly bars");
    env = await ctx.get("kis", "/uapi/overseas-price/v1/quotations/dailyprice", {
      headers: { tr_id: "HHDFS76240000" }, cacheTtl: 60,
      params: { AUTH: "", EXCD: String(a.exchange).toUpperCase(), SYMB: symbol.toUpperCase(), GUBN: gubn, BYMD: compact(end), MODP: adjusted ? "1" : "0" },
    });
    latestKey = "xymd"; timezone = "exchange local date"; unit = "local currency of the exchange";
  }
  return annotate(env, { asOf: { latest_bar: latestOf(env, latestKey), timezone }, frequency: PERIOD_NAME[period]!, unit, adjusted });
}

/** The newest bar's date of a KIS daily answer (output2 is newest first). */
function latestOf(env: Envelope, key: string): unknown {
  const output2 = asObject(env.data).output2;
  return Array.isArray(output2) && output2.length > 0 ? asObject(output2[0])[key] ?? null : null;
}

const DAILY_INPUT: Record<string, InputField> = {
  symbol: { type: "string", required: true, description: "domestic_stock: 6-digit code (005930). domestic_index: index code (0001 KOSPI, 1001 KOSDAQ, 2001 KOSPI 200). overseas_stock: ticker" },
  start: { type: "string", description: "domestic only, first day (YYYY-MM-DD and other usual forms); default end minus 140 days. At most 100 bars come back per call" },
  end: { type: "string", description: "last day; default today in Korea. Overseas returns 100 bars ending at this day" },
  market: { type: "string", enum: ["domestic_stock", "domestic_index", "overseas_stock"], default: "domestic_stock", description: "domestic_stock, domestic_index (KRX indexes) or overseas_stock" },
  period: { type: "string", enum: ["D", "W", "M", "Y"], default: "D", description: "D, W, M or Y (Y: domestic only)" },
  adjusted: { type: "boolean", default: true, description: "true = KIS adjusted prices (수정주가: splits, rights issues and other capital changes; cash dividends are not adjusted, so this is not a total-return series)" },
  exchange: EXCHANGE,
};

// Own-account inquiries: path, tr_id [real, paper] and the default parameters of each kind (the caller's params replace
// them). A null paper tr_id: the kind has no paper-trading version (no demo branch in the official examples_llm and none
// in the official paper Postman collection), so it is refused on paper before anything is sent.
type BalanceKind = [path: string, trIds: [real: string, paper: string | null], defaults: Record<string, string>];
const BALANCE_KINDS: Record<string, (today: string) => BalanceKind> = {
  domestic_stock: () => ["/uapi/domestic-stock/v1/trading/inquire-balance", ["TTTC8434R", "VTTC8434R"], {
    AFHR_FLPR_YN: "N", OFL_YN: "", INQR_DVSN: "02", UNPR_DVSN: "01", FUND_STTL_ICLD_YN: "N",
    FNCG_AMT_AUTO_RDPT_YN: "N", PRCS_DVSN: "00", CTX_AREA_FK100: "", CTX_AREA_NK100: "" }],
  overseas_stock: () => ["/uapi/overseas-stock/v1/trading/inquire-balance", ["TTTS3012R", "VTTS3012R"], {
    OVRS_EXCG_CD: "NASD", TR_CRCY_CD: "USD", CTX_AREA_FK200: "", CTX_AREA_NK200: "" }],
  domestic_futures: () => ["/uapi/domestic-futureoption/v1/trading/inquire-balance", ["CTFO6118R", "VTFO6118R"], {
    MGNA_DVSN: "01", EXCC_STAT_CD: "1", CTX_AREA_FK200: "", CTX_AREA_NK200: "" }],
  overseas_futures_positions: () => ["/uapi/overseas-futureoption/v1/trading/inquire-unpd", ["OTFM1412R", null], {
    FUOP_DVSN: "00", CTX_AREA_FK100: "", CTX_AREA_NK100: "" }],
  overseas_futures_deposit: (today) => ["/uapi/overseas-futureoption/v1/trading/inquire-deposit", ["OTFM1411R", null], {
    CRCY_CD: "TUS", INQR_DT: today }],
  overseas_stock_present: () => ["/uapi/overseas-stock/v1/trading/inquire-present-balance", ["CTRP6504R", "VTRP6504R"], {
    WCRC_FRCR_DVSN_CD: "02", NATN_CD: "000", TR_MKET_CD: "00", INQR_DVSN_CD: "00" }],
  account_assets: () => ["/uapi/domestic-stock/v1/trading/inquire-account-balance", ["CTRP6548R", null], {
    INQR_DVSN_1: "", BSPR_BF_DT_APLY_YN: "" }],
  pension_balance: () => ["/uapi/domestic-stock/v1/trading/pension/inquire-balance", ["TTTC2208R", null], {
    ACCA_DVSN_CD: "00", INQR_DVSN: "00", CTX_AREA_FK100: "", CTX_AREA_NK100: "" }],
  pension_present: () => ["/uapi/domestic-stock/v1/trading/pension/inquire-present-balance", ["TTTC2202R", null], {
    USER_DVSN_CD: "00", CTX_AREA_FK100: "", CTX_AREA_NK100: "" }],
  pension_deposit: () => ["/uapi/domestic-stock/v1/trading/pension/inquire-deposit", ["TTTC0506R", null], {
    ACCA_DVSN_CD: "00" }],
};

/** The kinds that have a paper-trading version. */
const PAPER_BALANCE_KINDS = Object.keys(BALANCE_KINDS).filter((k) => BALANCE_KINDS[k]!("")[1][1] !== null);

// The profile the tool is called with (its `account` argument) supplies the account number and app key. On paper (the
// paper profile or its family) the V tr_id is used, and a kind without a paper version is refused before sending.
async function balance(a: Params, ctx: ConnectorContext): Promise<Envelope> {
  const kind = String(a.kind);
  const [path, [real, paper], defaults] = BALANCE_KINDS[kind]!(compact(todayKst(ctx)));
  if (isPaper(ctx) && paper === null) {
    throw badArg(`kind ${kind} has no paper-trading version, so it cannot be read with account "${ctx.profile}"; on paper these kinds work: ${PAPER_BALANCE_KINDS.join(", ")}`);
  }
  const headers: Record<string, string> = { tr_id: isPaper(ctx) ? paper! : real };
  if (a.tr_cont !== undefined) headers.tr_cont = String(a.tr_cont);
  const env = await ctx.get("kis", path, { headers, params: { ...defaults, ...asObject(a.params) } });
  return annotate(env, {
    asOf: { note: "account state at retrieved_at" }, frequency: "snapshot",
    unit: "KRW for domestic; account/transaction currency for overseas (see field names)",
  });
}

const BALANCE_INPUT: Record<string, InputField> = {
  kind: {
    type: "string", enum: Object.keys(BALANCE_KINDS), default: "domestic_stock",
    description: "domestic_stock (TTTC8434R); overseas_stock (TTTS3012R; params OVRS_EXCG_CD NASD = all US, TR_CRCY_CD; on paper NASD is Nasdaq only, so read NYSE and AMEX too); overseas_stock_present (CTRP6504R, settled-basis balance of all countries; WCRC_FRCR_DVSN_CD 01 KRW | 02 foreign); domestic_futures (CTFO6118R); overseas_futures_positions (OTFM1412R); overseas_futures_deposit (OTFM1411R; params CRCY_CD TUS|TKR|USD, INQR_DT); account_assets (CTRP6548R, all asset classes, works for CMA/product 21 where domestic_stock is refused); pension_balance (TTTC2208R), pension_present (TTTC2202R), pension_deposit (TTTC0506R): retirement pension accounts (KIS issues no API key for DC pension accounts). On paper (account paper or paper_<x>) only domestic_stock, overseas_stock, overseas_stock_present and domestic_futures exist (V tr_ids); the others are refused",
  },
  params: { type: "object", description: "query parameters that replace the kind's defaults, e.g. CTX_AREA_FK100/CTX_AREA_NK100 to continue a long list; never CANO or ACNT_PRDT_CD" },
  tr_cont: { type: "string", enum: ["N"], description: "N with the CTX_AREA_* values of the previous answer (in params), when its upstream.tr_cont was M or F" },
};

// ---- error codes ------------------------------------------------------------------------------------------------
// KIS portal error-code table (apiportal.koreainvestment.com/faq-error-code, read 2026-11-18). Codes not listed here
// stay upstream_error with KIS's own message.

// The previous request's outcome is unclear ("직전 거래를 반드시 확인하세요"): EGW00301 connection timeout, EGW00302
// transaction timeout. A write or trade is then looked up (kis_order_status), never sent again.
const OUTCOME_UNKNOWN = new Set(["EGW00301", "EGW00302"]);
// The profile's keys are wrong or missing: AppKey / AppSecret missing (EGW00102, EGW00104) or invalid (EGW00103,
// EGW00105), invalid customer identification key (EGW00304).
const KEY_ERRORS = new Set(["EGW00102", "EGW00103", "EGW00104", "EGW00105", "EGW00304"]);
// The request itself is refused for sure: invalid request (EGW00101), invalid hashkey or Content-Type (EGW00131,
// EGW00132), invalid custtype (EGW00208), corporate customers cannot use paper trading (EGW00210), not a paper-trading
// tr_id (EGW00213), account number check (OPSQ2000, INVALID_CHECK_ACNO), market division code or field length
// (OPSQ2001, OPSQ2002), missing JSON body, header, seq_no or tr_id and parse errors (OPSQ9995 to OPSQ9999).
const REQUEST_ERRORS = new Set([
  "EGW00101", "EGW00131", "EGW00132", "EGW00208", "EGW00210", "EGW00213",
  "OPSQ2000", "OPSQ2001", "OPSQ2002", "OPSQ9995", "OPSQ9996", "OPSQ9997", "OPSQ9998", "OPSQ9999",
]);

/**
 * rt_cd other than 0 (or a token endpoint error_code of the key-error set) as a soft error: KIS's code and message,
 * and for known codes the cause (rate_limited, outcome_unknown, not_configured, bad_request) and what to do.
 */
function softError(data: unknown, _res: unknown, info?: { profile: string }): string | SoftError | undefined {
  const d = data as { rt_cd?: unknown; msg_cd?: unknown; msg1?: unknown; error_code?: unknown; error_description?: unknown } | null;
  if (!d || typeof d !== "object") return undefined;
  const profile = info?.profile ?? "default";
  const reRegister = `secret_request("kis"${profile === "default" ? "" : `, account="${profile}"`}) re-registers the app key and secret of profile "${profile}"; check that they are the ones KIS issued for that account (real and paper keys differ).`;
  // The token endpoint answers with error_code / error_description instead of rt_cd.
  if (d.rt_cd === undefined && typeof d.error_code === "string" && KEY_ERRORS.has(d.error_code)) {
    return { message: `KIS ${d.error_code}: ${String(d.error_description ?? "").trim()}`, cause: "not_configured", next_steps: [reRegister] };
  }
  if (String(d.rt_cd ?? "0") === "0") return undefined;
  const code = String(d.msg_cd ?? "");
  let msg = `KIS ${code}: ${String(d.msg1 ?? "").trim()}`;
  // The gateway's own rate limit (KIS answers it as HTTP 500): refused before it was processed.
  if (code === RATE_LIMITED) {
    return {
      message: msg, cause: "rate_limited", retry_in_s: 1,
      next_steps: [
        "KIS refused the call at its calls-per-second limit (EGW00201). Paper accounts allow about 2 calls per second "
          + "(the official examples keep 0.5 s between calls; real accounts 0.05 s). Wait retry_in_s and call again.",
      ],
    };
  }
  if (OUTCOME_UNKNOWN.has(code)) {
    return { message: `${msg} (KIS: check the previous transaction before anything else)`, cause: "outcome_unknown" };
  }
  if (KEY_ERRORS.has(code)) return { message: msg, cause: "not_configured", next_steps: [reRegister] };
  if (code === "OPSQ2000" || msg.includes("INVALID_CHECK_ACNO")) {
    msg += " (the app key used is not issued for this account; KIS app keys are per account). Check that this profile's app key is the one issued for that account; " +
      'secret_request("kis", account=<profile>) registers the app key, secret and account number of a profile';
  }
  if (code === "EGW00213") msg += " (a real-account tr_id was sent to the paper host; paper tr_ids start with V)";
  if (REQUEST_ERRORS.has(code)) return { message: msg, cause: "bad_request" };
  return msg;
}

/**
 * An approved trade, right before it is sent: the access token is taken again, so one that ran out while the order
 * waited for approval (the stored token is reused only with more than REUSE_MARGIN_S left; an approval may wait up to
 * an hour) is replaced by a new one. Nothing else changes. The token is a registered secret, masked in the approval
 * hash, so the hash still matches.
 */
async function refresh(p: PreparedRequest, ctx: ConnectorContext): Promise<PreparedRequest> {
  const key = p.meta.tokenKey;
  const host = p.meta.host;
  if (typeof key !== "string" || typeof host !== "string" || p.headers.authorization === undefined) return { ...p };
  const token = await accessToken(ctx, host, key);
  return { ...p, headers: { ...p.headers, authorization: `Bearer ${token}` } };
}

export const kis: ConnectorModule = {
  realtime: kisRealtime,
  prepare,
  refresh,
  describeTrade,
  // Filled in from the profile's account_no: shown masked to the approver and in write and trade audit bodies.
  maskedFields: ["CANO", "ACNT_PRDT_CD"],
  orderLookupHint,
  softError,
  // The token was rejected (invalid or expired): drop the stored one and let the pipeline rebuild the request.
  async retryHint(prepared: PreparedRequest, _res, data, ctx) {
    const code = field(data, "msg_cd");
    if (typeof code !== "string" || !TOKEN_ERRORS.has(code)) return false;
    const key = prepared.meta.tokenKey;
    if (typeof key !== "string") return false;
    // Drop the stored token only if it is the one this request carried; a parallel call may have renewed it already.
    const stored = ctx.kv.get(key);
    if (stored !== undefined && prepared.headers.authorization === `Bearer ${stored}`) await ctx.kv.delete(key);
    return true;
  },
  upstreamMeta(res) {
    const cont = res.headers.get("tr_cont");
    return cont ? { tr_cont: cont } : {};
  },
  tools: {
    quote: tool(QUOTE_INPUT, "Current price of a domestic or overseas stock or futures contract. Of a domestic stock also: hts_frgn_ehrt 외국인 지분율(소진율) %, frgn_hldn_qty shares held by foreigners, per, pbr, eps, bps, hts_avls 시가총액 in 억원 (hts_avls_read says it in words), w52_hgpr and w52_lwpr 52-week high and low. Needs no account.", quote),
    ranking: tool(RANKING_INPUT, "Korean stocks ranked by market value (시가총액 순위), by won or shares traded today (거래대금, 거래량 상위), or by today's rise or fall (급등주, 급락주): rank, code, name, price, change_pct, volume. "
      + "Use it for any \"top N of KOSPI or KOSDAQ\"; do not guess the names and quote them one by one. Needs no account.", ranking),
    daily: tool(DAILY_INPUT, "Daily, weekly, monthly or yearly bars of a domestic stock, a KRX index (KOSPI, KOSDAQ, KOSPI 200) or an overseas stock (up to 100 bars per call). "
      + "Net buying by foreigners, institutions and individuals (외국인·기관·개인 순매수) by day is not here but in get: one stock: get({connector: \"kis\", path: \"/uapi/domestic-stock/v1/quotations/inquire-investor\", headers: {tr_id: \"FHKST01010900\"}, params: {FID_COND_MRKT_DIV_CODE: \"J\", FID_INPUT_ISCD: \"005930\"}}), the last 30 days; "
      + "the whole market: path /uapi/domestic-stock/v1/quotations/inquire-investor-daily-by-market, tr_id FHPTJ04040000, params {fid_cond_mrkt_div_code: \"U\", fid_input_iscd: \"0001\", fid_input_iscd_1: \"KSP\", fid_input_iscd_2: \"0001\", fid_input_date_1: \"<last day, YYYYMMDD>\", fid_input_date_2: \"<the same day>\"} (KOSDAQ: 1001, KSQ, 1001), 300 days back from it. frgn_, orgn_, prsn_ntby_tr_pbmn: net buying in million won.", daily),
    balance: tool(BALANCE_INPUT, "Own-account inquiry (balance, positions, deposit, assets) of the profile named in account; the profile's account number is filled in. Never places orders.", balance),
    order: tool(ORDER_INPUT,
      "Domestic stock cash order (limit or market) from the account of the profile named in account. On the real host it is a trade: "
        + "it waits for the user's approval and is then sent once, never retried. account=paper (or a "
        + "paper_<x> profile) sends it to paper trading with that profile's own keys and no approval. KIS has no client order id: after an unclear outcome check kis_order_status before ordering again.",
      placeOrder, "trade"),
    cancel: tool(CANCEL_INPUT,
      "Cancel a domestic stock order (all that remains, or quantity shares), named by order_no and order_org_no from the "
        + "order answer. On the real host it is a trade that waits for approval; account=paper (or a paper_<x> profile) cancels in paper trading without approval.",
      cancelOrder, "trade"),
    order_status: tool(STATUS_INPUT,
      "Domestic stock orders and fills of the profile named in account, optionally "
        + "for one stock code or order number. Use it to check an order whose outcome was unclear before sending anything again.",
      orderStatus),
  },
};
