// KIS (Korea Investment & Securities) code module: the app key / secret / account of the chosen profile, the access
// token (issued through ctx.fetch, kept in the vault with its expiry, one issuance at a time per app key, one wait
// and retry on the one-per-minute issuance limit), and the account fields (CANO, ACNT_PRDT_CD) filled from the profile.
// Tools: quotes, bars and account inquiries; the domestic cash order, cancel and order status are in orders.ts (trades are described
// for approval and say how to look an unclear order up).
import { officialClose, saysClose, saysCloses, saysWhichDay } from "../../src/connectors/krx-day.js";
import { stockCodeOf } from "../../src/connectors/stock-name.js";
import { withAmounts } from "../../src/core/amounts.js";
import { kisRealtime } from "./realtime.js";
import { DIVIDENDS, DIVIDENDS_SAYS, DIVIDEND_YIELD, DIVIDEND_YIELD_SAYS, dividends, dividendYield } from "./dividends.js";
import { SHORT_SALE, SHORT_SALE_SAYS, shortSale, shortRanking } from "./short.js";
import { annotate, compact, DAY_MS, DOMESTIC_QUOTE, everyKisPart, INTERNAL_PATHS, isPaper, KIS_MORE, KST, PAPER_HOST, type Params, todayKst, payoutsSaid, volumeNotAdjusted } from "./common.js";
import { badArg, CANCEL_INPUT, cancelOrder, describeTrade, ORDER_INPUT, orderLookupHint, orderStatus, placeOrder, STATUS_INPUT } from "./orders.js";
import type { ConnectorContext, ConnectorModule, PrepareResult, SoftError } from "../../src/connectors/api.js";
import { catalogEntryFor } from "../../src/connectors/catalog.js";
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

/** The tr_ids KIS lists for a read's path, those of the profile's host only ("TTTC8434R/VTTC8434R": the V ones are paper trading's). A write's says buy or sell: the caller names it. */
function trIdsOf(ctx: ConnectorContext, method: string, path: string): string[] {
  if (method.toUpperCase() !== "GET") return [];
  const ids = catalogEntryFor(ctx.catalog ?? [], "GET", path)?.id.split("/") ?? [];
  return ids.length < 2 ? ids : ids.filter((id) => id.startsWith("V") === isPaper(ctx));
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
  if (!headers.tr_id) {
    const ids = trIdsOf(ctx, req.method, split.path);
    if (ids.length !== 1) throw new SonbalError("bad_request", ids.length > 1 ? `kis: headers.tr_id is required: one of ${ids.join(", ")} for this path (describe("kis", search) says which).`
      : "kis: headers.tr_id is required (e.g. FHKST01010100 for the domestic stock price).");
    headers.tr_id = ids[0]!;
  }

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
const MARKETS = ["domestic_stock", "overseas_stock", "domestic_futures", "domestic_futures_night", "overseas_futures"] as const;

const QUOTE_UNIT: Record<string, string> = {
  domestic_stock: "KRW; volume in shares",
  overseas_stock: "local currency of the exchange",
  domestic_futures: "index points / KRW per contract terms",
  domestic_futures_night: "index points / KRW per contract terms",
  overseas_futures: "contract price units of the exchange",
};

/** Index futures by the index's name: the start of their codes, and whether there is one for every month. */
const INDEX_FUTURES: Record<string, { code: string; monthly?: boolean }> = {
  KOSPI200: { code: "A01" }, 코스피200: { code: "A01" }, K200: { code: "A01" }, KOSDAQ150: { code: "A06" }, 코스닥150: { code: "A06" },
  MINIKOSPI200: { code: "A05", monthly: true }, 미니코스피200: { code: "A05", monthly: true },
};
/**
 * The codes of the nearest contract of an index future and of the one after it, for an index's name; undefined for any
 * other symbol. A contract trades until 15:20 of the second Thursday of its month; when that is a holiday it ended the
 * day before, and the one after it is the nearest (KIS then answers the first with nothing).
 */
export function nearestFuture(symbol: string, now: number): [string, string] | undefined {
  const index = INDEX_FUTURES[symbol.toUpperCase().replace(/[\s-]/g, "")];
  if (!index) return undefined;
  const kst = new Date(now + 9 * 3_600_000), out: string[] = [];
  for (let y = kst.getUTCFullYear(), m = kst.getUTCMonth(); out.length < 2; m === 11 ? (y++, m = 0) : m++) {
    if (!index.monthly && (m + 1) % 3 !== 0) continue;
    const thursday = 1 + ((4 - new Date(Date.UTC(y, m, 1)).getUTCDay() + 7) % 7) + 7;
    if (kst.getTime() < Date.UTC(y, m, thursday, 15, 20)) out.push(`${index.code}${y % 10}${String(m + 1).padStart(2, "0")}`);
  }
  return out as [string, string];
}

/** A domestic stock by its code or its company's name, and KIS's price of 0 for a code it does not have told as what it is. */
const ofAStock = (ask: (a: Params, ctx: ConnectorContext) => Promise<Envelope>) => async (a: Params, ctx: ConnectorContext): Promise<Envelope> => {
  if (String(a.market ?? "domestic_stock") !== "domestic_stock") return ask(a, ctx);
  const at = await stockCodeOf(ctx, String(a.symbol).trim());
  if ("error" in at) return { ok: false, cause: "bad_request", ...at };
  const env = await ask({ ...a, symbol: at.code }, ctx);
  if (!env.ok) return env;
  const d = asObject(env.data), now = asObject(d.output ?? d.output1);
  if (String(now.stck_prpr ?? "") === "0" && String(now.stck_mxpr ?? "0") === "0") return { ok: false, cause: "bad_request", error: `KIS has no stock with the code ${at.code}: it answered with a price of 0`, next_steps: ['The code by the company\'s name: opendart_company({corp_code: "<name>"}) (stock_code). A stock taken off the market has no price here: equity_ohlcv or datagokr_stock_price has its past ones.'] };
  return at.note === undefined ? env : { ...env, note: [at.note, env.note].filter(Boolean).join("; ") };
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
    if (env.ok) { const d = asObject(env.data); env = { ...env, data: { ...d, output: withItsSign(d.output) } }; }
  } else if (market === "domestic_futures" || market === "domestic_futures_night") {
    const night = market === "domestic_futures_night", nearest = nearestFuture(symbol, ctx.now());
    const read = (code: string): Promise<Envelope> => ctx.get("kis", "/uapi/domestic-futureoption/v1/quotations/inquire-price", {
      headers: { tr_id: "FHMIF10000000" }, params: { FID_COND_MRKT_DIV_CODE: night ? "CM" : "F", FID_INPUT_ISCD: code },
    });
    const empty = (e: Envelope): boolean => { const d = asObject(e.data); return e.ok && "output1" in d && Object.keys(asObject(d.output1)).length === 0; };
    let code = nearest?.[0] ?? symbol;
    env = await read(code);
    if (nearest && empty(env)) env = await read(code = nearest[1]);
    if (env.ok && !empty(env)) {
      const said = [...(nearest ? [`${code} is the nearest contract of ${symbol}`] : []),
        ...(night ? ["the night market (야간, 18:00 to 06:00 Korean time), or the last night when it is closed: futs_prdy_vrss and futs_prdy_ctrt are the change from futs_sdpr, the close of the day session before it. Leave futs_prdy_clpr out: it is the close of a day earlier and does not fit the change"] : [])];
      if (said.length > 0) env = { ...env, note: [env.note, ...said].filter((x) => x !== undefined).join("; ") };
    }
    if (empty(env)) {
      const now = nearestFuture("KOSPI200", ctx.now())![0];
      return {
        ...env, ok: false, cause: "bad_request",
        error: `KIS returned no futures quote for '${symbol}' (output1 empty): check the code format, e.g. ${now} = the nearest KOSPI200 futures`,
        next_steps: [`The contract may have expired. For the nearest one call kis_quote with symbol: "KOSPI200" (or "KOSDAQ150", "MINI KOSPI200") and the same market; now that is ${now} for KOSPI200.`, "The old 101W12 style code returns nothing."],
      };
    }
  } else {
    env = await ctx.get("kis", "/uapi/overseas-futureoption/v1/quotations/inquire-price", {
      headers: { tr_id: "HHDFC55010000" }, params: { SRS_CD: symbol.toUpperCase() },
    });
  }
  if (market === "domestic_stock" && env.ok) env = { ...env, data: withAmounts(env.data, KRW_NAMES) };
  const said = annotate(env, { asOf: { note: "real-time snapshot at retrieved_at (KIS may delay overseas quotes)" }, frequency: "snapshot", unit: QUOTE_UNIT[market]! });
  if (market === "domestic_futures") return saysWhichDay(said, ctx);
  if (market !== "domestic_stock") return said;
  const o = asObject(asObject(said.data).output);
  return saysClose(await saysWhichDay(said, ctx), ctx, { code: symbol, price: Number(o.stck_prpr), base: Number(o.stck_sdpr) });
}

/** What a caller also writes for a market: an exchange or a country (not NYSE or AMEX: they need exchange too, whose default is NASDAQ). */
const MARKET_WORDS: Record<string, string> = {
  ...Object.fromEntries(["KOSPI", "KOSDAQ", "KONEX", "KRX", "KR", "KOREA", "J", "domestic", "stock", "코스피", "코스닥", "국내", "국내주식"].map((w) => [w, "domestic_stock"])),
  ...Object.fromEntries(["NASDAQ", "NASD", "NAS", "US", "USA", "overseas", "foreign", "해외", "해외주식", "미국"].map((w) => [w, "overseas_stock"])),
};

const QUOTE_INPUT: Record<string, InputField> = {
  symbol: { type: "string", required: true, description: "domestic_stock: 6-digit code (005930). overseas_stock: ticker. domestic_futures and domestic_futures_night: KOSPI200, KOSDAQ150 or MINI KOSPI200 for the nearest contract, or a KRX futures code (A01703 = KOSPI200 futures of March 2027). overseas_futures: series code (ESZ26)" },
  market: { type: "string", enum: MARKETS, default: "domestic_stock", words: MARKET_WORDS, description: "domestic_stock: Korean stocks and ETFs. overseas_stock: foreign stocks (US ones too). domestic_futures: KRX futures, day session. domestic_futures_night: their night market (야간선물). overseas_futures: foreign futures." },
  exchange: EXCHANGE,
};

const RANKING_INPUT: Record<string, InputField> = {
  by: { type: "string", enum: ["market_cap", "traded_value", "volume", "gainers", "losers", "short_sale"], default: "market_cap", description: "market_cap (시가총액), traded_value (거래대금), volume (거래량), gainers (상승률), losers (하락률), short_sale (공매도 체결량 of one day; not the open balance 잔고)" },
  market: { type: "string", enum: ["kospi", "kosdaq", "all"], default: "kospi", description: "kospi (코스피), kosdaq (코스닥) or both together" },
  limit: { type: "integer", default: 10, description: "How many, 1 to 30 (KIS gives no more)." },
};

/** Amounts said in words beside their number, with the unit KIS gives them in. */
const KRW_NAMES = { market_cap_eok: 1e8, traded_value: 1, hts_avls: 1e8, acml_tr_pbmn: 1 };

/** How many days back a closing ranking is looked for: a long holiday, and the day the public data come after. */
const CLOSE_DAYS_BACK = 10;
const emptied = "KIS empties its rankings before the market opens (from about 05:00 Korean time)";

/** Every stock of the market at the last close before `day` (today) the public data portal has; undefined when the portal gives none. */
async function lastClose(market: string, ctx: ConnectorContext, day = todayKst(ctx)): Promise<{ env: Envelope; date: string; rows: Record<string, unknown>[] } | undefined> {
  const today = parseDay(day);
  for (let back = 1; back <= CLOSE_DAYS_BACK; back++) {
    const date = compact(minusDays(today, back));
    if ([0, 6].includes(new Date(`${date.slice(0, 4)}-${date.slice(4, 6)}-${date.slice(6)}T00:00:00Z`).getUTCDay())) continue;
    const env = await ctx.use("datagokr_stock_price", { date, rows: 4000 });
    if (!env.ok) return undefined;
    const items = asObject(asObject(asObject(asObject(env.data).response).body).items).item;
    const rows = (Array.isArray(items) ? items : []).map(asObject).filter((r) => (market === "all" ? r.mrktCtg !== "KONEX" : r.mrktCtg === market.toUpperCase()));
    if (rows.length > 0) return { env, date, rows };
  }
  return undefined;
}

/** The ranking at that close: what is left when KIS has emptied its own for the coming day. */
async function closingRanking(by: string, market: string, limit: number, ctx: ConnectorContext): Promise<Envelope | undefined> {
  const last = await lastClose(market, ctx);
  if (!last) return undefined;
  const { env, date, rows } = last;
  const of = (r: Record<string, unknown>): number => Number(by === "market_cap" ? r.mrktTotAmt : by === "traded_value" ? r.trPrc : by === "volume" ? r.trqu : r.fltRt);
  rows.sort((x, y) => (by === "losers" ? of(x) - of(y) : of(y) - of(x)));
  const data = rows.slice(0, limit).map((r, i) => ({
    rank: i + 1, code: String(r.srtnCd), name: r.itmsNm, ...(/^\d{5}[^0]$/.test(String(r.srtnCd)) ? { preferred: true } : {}),
    price: Number(r.clpr), change_pct: Number(r.fltRt), volume: Number(r.trqu), market_cap_eok: Math.round(Number(r.mrktTotAmt) / 1e8), traded_value: Number(r.trPrc),
  }));
  return annotate({ ...env, data: withAmounts(data, KRW_NAMES), note: `${emptied}, so this is the ranking at the close of ${date} from the public data portal (금융위원회 주식시세정보) instead: name that source and that day` },
    { asOf: { latest_bar: date, timezone: KST }, frequency: "daily", unit: "price and traded_value in KRW; market_cap_eok in 억원 (10,000 = 1조원); volume in shares; change_pct against the previous close" });
}

/** The first places of the Korean market, in one shape for the three addresses KIS has for them. */
async function ranking(a: Params, ctx: ConnectorContext): Promise<Envelope> {
  const by = String(a.by), code = { kospi: "0001", kosdaq: "1001", all: "0000" }[String(a.market)]!;
  const limit = Math.max(1, Math.min(Number(a.limit), 30));
  if (by === "short_sale") return shortRanking(code, limit, ctx);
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
  const said = await saysWhichDay(annotate({ ...env, data: withAmounts(data, KRW_NAMES), note: `${untraded ? "nothing has traded today yet: price and market cap are the last close's" : "today's session, or the last one before the market opens"}${data.some((r) => r.preferred) ? "; preferred: true marks preferred shares (우선주), which many rankings of companies leave out" : ""}${code === "0000" && (by === "volume" || by === "traded_value") ? "; the two markets together include ETFs and ETNs: ask for kospi or kosdaq to have companies only" : ""}` },
    { asOf: { note: "real-time snapshot at retrieved_at" }, frequency: "snapshot", unit: "price and traded_value in KRW; market_cap_eok in 억원 (10,000 = 1조원); volume in shares; change_pct against the previous close" }), ctx);
  return untraded ? said : saysCloses(said, ctx, said.data as typeof data, (r, i) => { const won = Math.abs(Number(asObject(output[i]).prdy_vrss)); return Number(r.change_pct) < 0 ? -won : won; });
}

const SCREEN_INPUT: Record<string, InputField> = {
  market: { type: "string", enum: ["kospi", "kosdaq", "all"], default: "kospi", description: "kospi (코스피), kosdaq (코스닥) or both together" },
  min_cap_eok: { type: "number", default: 10000, description: "Smallest market value in 억원: 10000 = 1조원. A lower one means more stocks to read and a longer wait." },
  per_max: { type: "number", description: "PER at most this; companies with a loss (PER below 0) or no PER are left out" },
  per_min: { type: "number", description: "PER at least this" },
  pbr_max: { type: "number", description: "PBR at most this" },
  pbr_min: { type: "number", description: "PBR at least this" },
  sort: { type: "string", enum: ["per", "pbr", "market_cap"], default: "per", description: "per or pbr: lowest first; market_cap: largest first" },
  limit: { type: "integer", default: 50, description: "How many rows at most" },
};
const SCREEN_MOST = 400;
/** Quotes in flight at once: the app key's 18 a second are shared with whatever else trades on it. */
const SCREEN_AT_ONCE = 4;

/** Stocks by value: KIS has no list with PER, so the larger companies of the last close are quoted one by one here. */
async function screen(a: Params, ctx: ConnectorContext): Promise<Envelope> {
  const num = (k: string): number | undefined => (a[k] === undefined ? undefined : Number(a[k]));
  const [perMax, perMin, pbrMax, pbrMin] = [num("per_max"), num("per_min"), num("pbr_max"), num("pbr_min")];
  if ([perMax, perMin, pbrMax, pbrMin].every((v) => v === undefined)) return { ok: false, cause: "bad_request", error: 'kis_screen needs at least one of per_max, per_min, pbr_max, pbr_min, e.g. {"per_max": 5}; for the largest companies alone use kis_ranking' };
  const last = await lastClose(String(a.market), ctx);
  if (!last) return { ok: false, cause: "upstream_error", error: "the list of listed stocks (datagokr_stock_price, 공공데이터포털) could not be read, and kis_screen starts from it", next_steps: ['See why: describe("datagokr"). A single stock\'s PER: kis_quote({symbol: "005930"}).'] };
  const cap = (r: Record<string, unknown>): number => Number(r.mrktTotAmt) / 1e8;
  const large = last.rows.filter((r) => cap(r) >= Number(a.min_cap_eok) && String(r.srtnCd).endsWith("0")).sort((x, y) => cap(y) - cap(x));
  const asked = large.slice(0, SCREEN_MOST), unread: string[] = [];
  const found: Record<string, unknown>[] = [];
  let loss = 0, none = 0, next = 0, first: Envelope | undefined, failed: Envelope | undefined;
  const worker = async (): Promise<void> => {
    while (next < asked.length) {
      const r = asked[next++]!, code = String(r.srtnCd);
      const env = await ctx.get("kis", "/uapi/domestic-stock/v1/quotations/inquire-price", { headers: { tr_id: "FHKST01010100" }, cacheTtl: 600, params: { FID_COND_MRKT_DIV_CODE: "J", FID_INPUT_ISCD: code } });
      if (!env.ok) { failed ??= env; unread.push(String(r.itmsNm)); if (unread.length > 10 && found.length + loss + none === 0) return; continue; }
      first ??= env;
      const q = asObject(asObject(env.data).output), per = Number(q.per), pbr = Number(q.pbr);
      if (per < 0) loss++; else if (!(per > 0)) none++;
      found.push({ code, name: r.itmsNm, per, pbr, eps: Number(q.eps), bps: Number(q.bps), price: Number(q.stck_prpr), market_cap_eok: Number(q.hts_avls), industry: q.bstp_kor_isnm });
    }
  };
  await Promise.all(Array.from({ length: SCREEN_AT_ONCE }, worker));
  if (!first) return failed ?? { ...last.env, data: [], note: `no ordinary stock of ${String(a.market)} is worth ${Number(a.min_cap_eok)}억원 or more at the close of ${last.date}` };
  const byPer = perMax !== undefined || perMin !== undefined, byPbr = pbrMax !== undefined || pbrMin !== undefined;
  const kept = found.filter((r) => {
    const per = Number(r.per), pbr = Number(r.pbr);
    return (!byPer || (per > 0 && per <= (perMax ?? Infinity) && per >= (perMin ?? 0))) && (!byPbr || (pbr > 0 && pbr <= (pbrMax ?? Infinity) && pbr >= (pbrMin ?? 0)));
  });
  const sort = String(a.sort);
  // A loss has no place among the cheapest: it goes last where the order is by PER.
  const place = (r: Record<string, unknown>): number => (sort === "market_cap" ? -Number(r.market_cap_eok) : Number(r[sort]) > 0 ? Number(r[sort]) : Infinity);
  kept.sort((x, y) => { const p = place(x), q = place(y); return p === q ? 0 : p - q; });
  const limit = Math.max(1, Number(a.limit)), data = kept.slice(0, limit);
  const say = [
    `${kept.length} of the ${found.length} ordinary stocks read fit (${String(a.market)}, ${Number(a.min_cap_eok)}억원 or more at the close of ${last.date}, preferred shares left out)`,
    ...(kept.length > data.length ? [`the first ${data.length} are shown: limit shows more`] : []),
    ...(byPer ? [`${loss} with a loss and ${none} without a PER are left out`] : []),
    ...(large.length > asked.length ? [`${large.length - asked.length} smaller stocks were NOT read (at most ${SCREEN_MOST} a call): raise min_cap_eok or say so`] : []),
    ...(unread.length > 0 ? [`${unread.length} could NOT be read, say so: ${unread.slice(0, 10).join(", ")}`] : []),
  ];
  return saysClose(annotate({ ...first, data: withAmounts(data, KRW_NAMES), note: say.join("; ") },
    { asOf: { note: "prices at retrieved_at, at most 10 minutes old" }, frequency: "snapshot", unit: "price, eps, bps in KRW; market_cap_eok in 억원 (10,000 = 1조원); per and pbr are KIS's own, on the last reported earnings" }), ctx);
}

const PERIOD_NAME: Record<string, string> = { D: "daily", W: "weekly", M: "monthly", Y: "yearly" };
/** What equity_ohlcv calls the indexes. */
const INDEX_NAMES: Record<string, string> = { "0001": "KOSPI", "1001": "KOSDAQ", "2001": "KOSPI200" };
/** Abroad KIS sends the change in price (diff) without its sign, beside a rate that has one: 1.82 for a fall. sign 4 and 5 are falls. */
function withItsSign(row: unknown): unknown {
  const r = asObject(row);
  return /^[45]$/.test(String(r.sign)) && typeof r.diff === "string" && /^\s*\d/.test(r.diff) && Number(r.diff) > 0 ? { ...r, diff: `-${r.diff.trim()}` } : row;
}

/** KIS leaves out the week, month or year the first day falls in (from 2026-11-01 no November): asked from one period earlier, and what ends before the start is dropped. */
const ONE_PERIOD: Record<string, number> = { W: 7, M: 31, Y: 366 };
function fromItsPeriod(env: Envelope, period: string, start: string | undefined): Envelope {
  const d = asObject(env.data), rows = d.output2;
  if (!env.ok || start === undefined || ONE_PERIOD[period] === undefined || !Array.isArray(rows)) return env;
  // A week's bar bears its first trading day, a month's and a year's the last.
  const first = period === "W" ? compact(minusDays(start, 6)) : compact(start).slice(0, period === "M" ? 6 : 4);
  return { ...env, data: { ...d, output2: rows.filter((r) => { const day = String(asObject(r).stck_bsop_date ?? ""); return day === "" || day.slice(0, first.length) >= first; }) } };
}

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
        FID_COND_MRKT_DIV_CODE: "J", FID_INPUT_ISCD: symbol, FID_INPUT_DATE_1: compact(start === undefined ? minusDays(end, 140) : minusDays(start, ONE_PERIOD[period] ?? 0)), FID_INPUT_DATE_2: compact(end),
        FID_PERIOD_DIV_CODE: period, FID_ORG_ADJ_PRC: adjusted ? "0" : "1",
      },
    });
    env = fromItsPeriod(env, period, start);
    latestKey = "stck_bsop_date"; timezone = KST; unit = "KRW; acml_vol shares";
  } else if (market === "domestic_index") {
    // KRX sector and market indexes (업종): 0001 KOSPI, 1001 KOSDAQ, 2001 KOSPI 200. Index levels have no adjustment.
    env = await ctx.get("kis", "/uapi/domestic-stock/v1/quotations/inquire-daily-indexchartprice", {
      headers: { tr_id: "FHKUP03500100" }, cacheTtl: 60,
      params: {
        FID_COND_MRKT_DIV_CODE: "U", FID_INPUT_ISCD: symbol, FID_INPUT_DATE_1: compact(start === undefined ? minusDays(end, 140) : minusDays(start, ONE_PERIOD[period] ?? 0)), FID_INPUT_DATE_2: compact(end),
        FID_PERIOD_DIV_CODE: period,
      },
    });
    env = fromItsPeriod(env, period, start);
    latestKey = "stck_bsop_date"; timezone = KST; unit = "index points (bstp_nmix_prpr close, _oprc open, _hgpr high, _lwpr low); acml_vol as KIS reports it";
    return annotate({ ...env, ...cutNote(env, latestKey, start, INDEX_NAMES[symbol] ?? symbol) }, { asOf: { latest_bar: latestOf(env, latestKey), timezone }, frequency: PERIOD_NAME[period]!, unit });
  } else {
    const gubn = OVERSEAS_GUBN[period];
    if (gubn === undefined) return bad("overseas daily supports D, W, M (period Y is not available); use period D, W or M, or kis_daily on domestic_stock for yearly bars");
    env = await ctx.get("kis", "/uapi/overseas-price/v1/quotations/dailyprice", {
      headers: { tr_id: "HHDFS76240000" }, cacheTtl: 60,
      params: { AUTH: "", EXCD: String(a.exchange).toUpperCase(), SYMB: symbol.toUpperCase(), GUBN: gubn, BYMD: compact(end), MODP: adjusted ? "1" : "0" },
    });
    latestKey = "xymd"; timezone = "exchange local date"; unit = "local currency of the exchange";
    // KIS takes no start here and always sends 100 bars: the ones before the day asked for are left out.
    if (env.ok && Array.isArray(asObject(env.data).output2)) { const d = asObject(env.data); env = { ...env, data: { ...d, output2: (d.output2 as unknown[]).map(withItsSign) } }; }
    const all = asObject(env.data).output2;
    if (env.ok && start !== undefined && Array.isArray(all)) {
      const kept = all.filter((r) => String(asObject(r)[latestKey] ?? "") >= compact(start));
      env = { ...env, ...cutNote(env, latestKey, start, symbol), data: { ...asObject(env.data), output2: kept } };
    }
    const shown = asObject(env.data).output2;
    if (env.ok && adjusted && Array.isArray(shown) && volumeNotAdjusted(shown)) env = { ...env, note: [env.note, "a split is in these bars: the prices are adjusted for it, tvol (volume) before it is not (KIS leaves it as traded). equity_ohlcv gives both adjusted"].filter(Boolean).join("; ") };
  }
  const cut = market === "domestic_stock" ? cutNote(env, latestKey, start, symbol).note : undefined, paid = market === "domestic_stock" && adjusted ? payoutsSaid((asObject(env.data).output2 as unknown[] | undefined) ?? []) : undefined;
  const said = annotate({ ...env, ...(cut !== undefined || paid !== undefined ? { note: [cut, paid].filter(Boolean).join("; ") } : {}) }, { asOf: { latest_bar: latestOf(env, latestKey), timezone }, frequency: PERIOD_NAME[period]!, unit, adjusted });
  const day = market === "domestic_stock" && env.ok ? (await officialClose(ctx, symbol))?.date : undefined, newest = String(latestOf(env, latestKey));
  if (day === undefined || end < day || newest > compact(day) || (period === "D" && newest !== compact(day))) return said;
  return saysClose(said, ctx, { code: symbol, price: Number(asObject((asObject(env.data).output2 as unknown[])[0]).stck_clpr) });
}

/** Said where a period longer than one call gives came back cut: it was asked for piece by piece, a dozen calls. */
function cutNote(env: Envelope, key: string, start: string | undefined, symbol: string): { note?: string } {
  const rows = asObject(env.data).output2;
  if (start === undefined || !Array.isArray(rows) || rows.length < 50) return {};
  const oldest = String(asObject(rows.at(-1))[key] ?? "");
  if (!/^\d{8}$/.test(oldest) || oldest <= compact(shiftDays(start, 7))) return {};
  return { note: `only the newest ${rows.length} bars, back to ${oldest}: the days from ${start} on before it are NOT here. All of them in one call: equity_ohlcv({"symbol": "${symbol}", "start": "${start}"}); several stocks side by side, also as a CSV file: align` };
}
const shiftDays = (day: string, n: number): string => minusDays(day, -n);

/** The newest bar's date of a KIS daily answer (output2 is newest first). */
function latestOf(env: Envelope, key: string): unknown {
  const output2 = asObject(env.data).output2;
  return Array.isArray(output2) && output2.length > 0 ? asObject(output2[0])[key] ?? null : null;
}

const DAILY_INPUT: Record<string, InputField> = {
  symbol: { type: "string", required: true, description: "domestic_stock: 6-digit code (005930). domestic_index: index code (0001 KOSPI, 1001 KOSDAQ, 2001 KOSPI 200). overseas_stock: ticker" },
  start: { type: "string", description: "domestic only, first day (YYYY-MM-DD and other usual forms); default end minus 140 days. At most 100 bars come back per call (of an index 50), the newest; equity_ohlcv reads a longer period in one call" },
  end: { type: "string", description: "last day; default today in Korea. Overseas returns 100 bars ending at this day" },
  market: { type: "string", enum: ["domestic_stock", "domestic_index", "overseas_stock"], default: "domestic_stock", description: "domestic_stock, domestic_index (KRX indexes) or overseas_stock" },
  period: { type: "string", enum: ["D", "W", "M", "Y"], default: "D", description: "D, W, M or Y (Y: domestic only)" },
  adjusted: { type: "boolean", default: true, description: "true = KIS adjusted prices (수정주가: splits, rights issues and other capital changes, and the payouts of an ETF; a stock's cash dividends are not adjusted, so this is not a total-return series)" },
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
  const params = { ...defaults, ...asObject(a.params) };
  const env = a.tr_cont !== undefined ? await ctx.get("kis", path, { headers, params }) : await everyKisPart(ctx, path, headers, params);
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
  tr_cont: { type: "string", enum: ["N"], description: "Leave it out: the whole account is read, also when KIS sends it in parts. N, with the CTX_AREA_* values of an earlier answer in params, reads one part only" },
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
  upstreamMeta(res, data) {
    const cont = res.headers.get("tr_cont");
    // An ETF's holdings: KIS gives the 30 largest and only the count says that there are 201.
    const d = data as { output1?: { etf_cnfg_issu_cnt?: unknown }; output2?: unknown } | null | undefined;
    const all = Number(d?.output1?.etf_cnfg_issu_cnt ?? 0), given = Array.isArray(d?.output2) ? d.output2.length : 0;
    return { ...(cont ? { tr_cont: cont } : {}), ...(/^[MF]$/.test(cont?.trim() ?? "") ? { more_follows: KIS_MORE } : {}), ...(given > 0 && all > given ? { rows_missing: `these are the largest ${given} of the ETF's ${all} holdings; KIS gives no more: say so, and read the manager's page for the rest` } : {}) };
  },
  tools: {
    quote: tool(QUOTE_INPUT, "Current price of a domestic or overseas stock or futures contract. Of a domestic stock also: hts_frgn_ehrt 외국인 지분율(소진율) %, frgn_hldn_qty shares held by foreigners, per, pbr, eps, bps, hts_avls 시가총액 in 억원 (hts_avls_read says it in words), w52_hgpr and w52_lwpr 52-week high and low. Needs no account.", ofAStock(quote)),
    ranking: tool(RANKING_INPUT, "Today only (a week, month or year: datagokr_stock_movers). Korean stocks ranked by market value (시가총액 순위), by won or shares traded today (거래대금, 거래량 상위), by today's rise or fall (급등주, 급락주), or by shares sold short (공매도 상위): rank, code, name, price, change_pct, volume. "
      + "Use it for any \"top N of KOSPI or KOSDAQ\"; do not guess the names and quote them one by one. Needs no account.", ranking),
    dividend_yield: tool(DIVIDEND_YIELD, DIVIDEND_YIELD_SAYS, async (a, ctx) => {
      const env = await dividendYield(a, ctx, compact(todayKst(ctx)), (day) => lastClose(String(a.market), ctx, day));
      return env.ok ? annotate(env, { asOf: { note: "prices at the last close the note names" }, frequency: "snapshot", unit: "yield_pct in %; dividends_per_share and price in KRW; market_cap_eok in 억원 (10,000 = 1조원)" }) : env;
    }),
    dividends: tool(DIVIDENDS, DIVIDENDS_SAYS, async (a, ctx) => {
      const env = await dividends(a, ctx, compact(todayKst(ctx)));
      return env.ok ? annotate(env, { asOf: { note: "as the securities depository (예탁결제원) has it now" }, frequency: "one row a record date", unit: "won_per_share in KRW before tax" }) : env;
    }),
    short_sale: tool(SHORT_SALE, SHORT_SALE_SAYS, shortSale),
    screen: tool(SCREEN_INPUT, "Korean stocks picked by PER or PBR (저PER, 저PBR 종목, 조건에 맞는 종목 찾기) among the companies above a market value: code, name, per, pbr, eps, bps, price, market_cap_eok, industry. "
      + "One call reads them all; do not quote stocks one by one for it. It takes about half a minute for 200 stocks. Needs no account.", screen),
    daily: tool(DAILY_INPUT, "For more than 100 days, or several stocks side by side or in one file, do not split it into calls of this tool: equity_ohlcv and align give all of it at once. Daily, weekly, monthly or yearly bars of a domestic stock, a KRX index (KOSPI, KOSDAQ, KOSPI 200) or an overseas stock (up to 100 bars per call, 50 of an index). "
      + "Net buying by foreigners, institutions and individuals (외국인·기관·개인 순매수) by day is not here but in get: one stock: get({connector: \"kis\", path: \"/uapi/domestic-stock/v1/quotations/inquire-investor\", headers: {tr_id: \"FHKST01010900\"}, params: {FID_COND_MRKT_DIV_CODE: \"J\", FID_INPUT_ISCD: \"005930\"}}), the last 30 days; "
      + "the whole market: path /uapi/domestic-stock/v1/quotations/inquire-investor-daily-by-market, tr_id FHPTJ04040000, params {fid_cond_mrkt_div_code: \"U\", fid_input_iscd: \"0001\", fid_input_iscd_1: \"KSP\", fid_input_iscd_2: \"0001\", fid_input_date_1: \"<last day, YYYYMMDD>\", fid_input_date_2: \"<the same day>\"} (KOSDAQ: 1001, KSQ, 1001), 300 days back from it. frgn_, orgn_, prsn_ntby_tr_pbmn: net buying in million won.", ofAStock(daily)),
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
