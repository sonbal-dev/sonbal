// KIS domestic cash orders: place, cancel and status tools, trade descriptions for the approval step and the order
// lookup hint. Split out of index.ts.
import type { ConnectorContext } from "../../src/connectors/api.js";
import { parseDay } from "../../src/core/annotate.js";
import type { InputField } from "../../src/connectors/schema.js";
import type { TradeDescription } from "../../src/core/trade-describe.js";
import { SonbalError } from "../../src/core/types.js";
import type { CallerRequest, Envelope, PreparedRequest } from "../../src/core/types.js";
import { annotate, compact, DOMESTIC_QUOTE, everyKisPart, isPaper, KST, type Params, todayKst } from "./common.js";
import { asObject, canonicalPath } from "../../src/connectors/helpers.js";

// ---- orders (domestic stock, cash) --------------------------------------------------------------------------------
// Paths, tr_ids and body fields: the KIS portal and its official examples.
// KIS has no client order id for personal accounts: a resend cannot be told apart from the first order, so an unclear
// outcome points to kis_order_status before anything is sent again.

const ORDER_CASH = "/uapi/domestic-stock/v1/trading/order-cash";
const ORDER_RVSECNCL = "/uapi/domestic-stock/v1/trading/order-rvsecncl";
const DAILY_CCLD = "/uapi/domestic-stock/v1/trading/inquire-daily-ccld";

/** tr_id by request and host: [real, paper]. */
const TR: Record<"buy" | "sell" | "cancel" | "status", [real: string, paper: string]> = {
  buy: ["TTTC0012U", "VTTC0012U"],
  sell: ["TTTC0011U", "VTTC0011U"],
  cancel: ["TTTC0013U", "VTTC0013U"],
  status: ["TTTC0081R", "VTTC0081R"],      // orders of the last 3 months
};
// The same choice as prepare's host: the paper profile (or its family) means the paper host and the V tr_ids.
const trOf = (kind: keyof typeof TR, ctx: ConnectorContext): string => TR[kind][isPaper(ctx) ? 1 : 0];
// The side of an order-cash tr_id, current and replaced ones (0801U/0802U), for describing a raw send.
const SIDE_OF: Record<string, string> = {
  TTTC0012U: "BUY", VTTC0012U: "BUY", TTTC0802U: "BUY", VTTC0802U: "BUY",
  TTTC0011U: "SELL", VTTC0011U: "SELL", TTTC0801U: "SELL", VTTC0801U: "SELL",
};
const ORD_DVSN = { limit: "00", market: "01" } as const;
const ORD_DVSN_NAME: Record<string, string> = { "00": "LIMIT", "01": "MARKET" };

export const badArg = (message: string): SonbalError => new SonbalError("bad_request", `kis: ${message}; nothing was sent.`);

// PDNO: a 6-character stock code (digits, or letters and digits for newer listings), or an ETN code Q + 6 digits.
const STOCK_CODE = /^(?:[0-9A-Z]{6}|Q\d{6})$/;
const ORDER_NO = /^\d{1,10}$/;          // ODNO, ORGN_ODNO
const ORG_NO = /^\d{1,5}$/;             // KRX_FWDG_ORD_ORGNO

/** A stock code (PDNO), upper-cased. */
function stockCode(v: unknown): string {
  const s = typeof v === "string" ? v.trim().toUpperCase() : "";
  if (!STOCK_CODE.test(s)) throw badArg(`symbol must be a 6-character stock code such as 005930, or an ETN code such as Q500001 (got ${JSON.stringify(v)})`);
  return s;
}

/** A whole positive number (a number or a string of digits) as KIS takes it: plain digits, no leading zeros. */
function wholeArg(name: string, v: unknown, maxDigits: number, what = "number"): string {
  const s = typeof v === "number" && Number.isSafeInteger(v) ? String(v) : typeof v === "string" ? v.trim() : "";
  const digits = /^\d+$/.test(s) ? s.replace(/^0+(?=\d)/, "") : "";
  if (digits === "" || digits === "0" || digits.length > maxDigits) throw badArg(`${name} must be a whole positive ${what} (got ${JSON.stringify(v)})`);
  return digits;
}

/**
 * An order number (ODNO, up to 10 digits) or the KRX order organisation number (up to 5 digits): a string exactly as KIS
 * returned it, so a leading 0 is never lost; nothing is padded.
 */
function idArg(name: string, v: unknown, pattern: RegExp, maxDigits: number): string {
  const s = typeof v === "string" ? v.trim() : "";
  if (!pattern.test(s)) throw badArg(`${name} must be a string of up to ${maxDigits} digits, as KIS returned it (got ${JSON.stringify(v)})`);
  return s;
}

export async function placeOrder(a: Params, ctx: ConnectorContext): Promise<Envelope> {
  const type = String(a.order_type) as keyof typeof ORD_DVSN;
  const body: Record<string, string> = {
    PDNO: stockCode(a.symbol), ORD_DVSN: ORD_DVSN[type], ORD_QTY: wholeArg("quantity", a.quantity, 10), ORD_UNPR: "0",
  };
  if (type === "limit") {
    if (a.price === undefined) throw badArg("a limit order needs price (KRW)");
    body.ORD_UNPR = wholeArg("price", a.price, 19, "number of KRW");
  } else if (a.price !== undefined) {
    throw badArg("price applies to limit orders only; a market order is sent with ORD_UNPR \"0\"");
  }
  // CANO and ACNT_PRDT_CD come from the profile in prepare; EXCG_ID_DVSN_CD is left out (KRX, the only one on paper).
  return ctx.send("kis", ORDER_CASH, "POST", { headers: { tr_id: trOf(a.side === "sell" ? "sell" : "buy", ctx) }, body });
}

export async function cancelOrder(a: Params, ctx: ConnectorContext): Promise<Envelope> {
  const hasQty = a.quantity !== undefined;
  // all_remaining defaults to true unless a quantity is given; both together are ambiguous. ("all" is a reserved tool argument.)
  const all = a.all_remaining === undefined ? !hasQty : a.all_remaining === true;
  if (all && hasQty) throw badArg("give quantity for a partial cancel (all_remaining=false), or all_remaining=true without quantity");
  if (!all && !hasQty) throw badArg("a partial cancel (all_remaining=false) needs quantity");
  const body: Record<string, string> = {
    KRX_FWDG_ORD_ORGNO: idArg("order_org_no", a.order_org_no, ORG_NO, 5),
    ORGN_ODNO: idArg("order_no", a.order_no, ORDER_NO, 10),
    ORD_DVSN: "00",
    RVSE_CNCL_DVSN_CD: "02",                                            // 01 modify, 02 cancel
    // All that remains: ORD_QTY "0" with QTY_ALL_ORD_YN Y (official legacy sample legacy/Sample01/kis_domstk.py:
    // '[잔량전부 취소/정정주문] "0" 설정 ( QTY_ALL_ORD_YN=Y 설정 )'); a part: that quantity with N.
    ORD_QTY: all ? "0" : wholeArg("quantity", a.quantity, 10),
    ORD_UNPR: "0",
    QTY_ALL_ORD_YN: all ? "Y" : "N",
    // Required in the official example (order_rvsecncl.py); kis_order places KRX orders only, and paper is KRX only.
    EXCG_ID_DVSN_CD: "KRX",
  };
  return ctx.send("kis", ORDER_RVSECNCL, "POST", { headers: { tr_id: trOf("cancel", ctx) }, body });
}

/** The day `months` calendar months before `day` (YYYY-MM-DD). */
function monthsBefore(day: string, months: number): string {
  const [y, m, d] = day.split("-").map(Number) as [number, number, number];
  return new Date(Date.UTC(y, m - 1 - months, d)).toISOString().slice(0, 10);
}

export async function orderStatus(a: Params, ctx: ConnectorContext): Promise<Envelope> {
  const today = todayKst(ctx);
  const end = a.end !== undefined ? parseDay(String(a.end)) : today;
  const start = a.start !== undefined ? parseDay(String(a.start)) : end;
  if (end > today) throw badArg(`end (${end}) is after today in Korea (${today})`);
  if (start > end) throw badArg(`start (${start}) is after end (${end})`);
  // The dates are checked above; params may not change them behind that check.
  const extra = asObject(a.params);
  const dated = Object.keys(extra).filter((k) => ["INQR_STRT_DT", "INQR_END_DT"].includes(k.toUpperCase()));
  if (dated.length > 0) throw badArg(`params cannot set ${dated.join(", ")}; use start and end`);
  if (start < monthsBefore(today, 3)) {
    throw badArg(`kis_order_status covers the last 3 months (TTTC0081R); for orders from before ${monthsBefore(today, 3)} call `
      + `get("kis", "${DAILY_CCLD}", headers tr_id CTSC9215R (paper VTSC9215R), account=<profile>) with the same query`);
  }
  const params: Record<string, unknown> = {
    INQR_STRT_DT: compact(start), INQR_END_DT: compact(end), SLL_BUY_DVSN_CD: "00",
    PDNO: a.symbol !== undefined ? stockCode(a.symbol) : "", CCLD_DVSN: "00", INQR_DVSN: "00", INQR_DVSN_3: "00",
    ORD_GNO_BRNO: "", ODNO: a.order_no !== undefined ? idArg("order_no", a.order_no, ORDER_NO, 10) : "", INQR_DVSN_1: "",
    CTX_AREA_FK100: "", CTX_AREA_NK100: "", EXCG_ID_DVSN_CD: "KRX",
    ...extra,
  };
  const headers: Record<string, string> = { tr_id: trOf("status", ctx) };
  if (a.tr_cont !== undefined) headers.tr_cont = String(a.tr_cont);
  const env = a.tr_cont !== undefined ? await ctx.get("kis", DAILY_CCLD, { headers, params }) : await everyKisPart(ctx, DAILY_CCLD, headers, params);
  return annotate(env, {
    asOf: { note: "orders and fills at retrieved_at", timezone: KST }, frequency: "snapshot",
    unit: "prices and amounts in KRW; quantities in shares",
  });
}

const positive = (v: unknown): number | undefined => {
  const n = typeof v === "string" && /^\d+$/.test(v.trim()) ? Number(v) : NaN;
  return Number.isFinite(n) && n > 0 ? n : undefined;
};

/** The current price of a domestic stock (kis_quote's read), or undefined when there is none. */
async function currentPrice(code: string, ctx: ConnectorContext): Promise<number | undefined> {
  try {
    const env = await ctx.get("kis", DOMESTIC_QUOTE, { headers: { tr_id: "FHKST01010100" }, params: { FID_COND_MRKT_DIV_CODE: "J", FID_INPUT_ISCD: code } });
    return env.ok ? positive(asObject(asObject(env.data).output).stck_prpr) : undefined;
  } catch {
    return undefined;   // no price, no amount: the approval then asks a person
  }
}

const bodyFields = (p: PreparedRequest): Record<string, string> => {
  const parsed: unknown = p.body === undefined ? {} : JSON.parse(p.body);
  return Object.fromEntries(Object.entries(asObject(parsed)).map(([k, v]) => [k, String(v)]));
};

/**
 * What a trade does, for the person approving it, e.g. `BUY 10 005930 LIMIT @ 70000 KRW (live, profile stock)`. The
 * account number is never in it, only the profile name. Amount in KRW: price x quantity, or for a market order estimated
 * from the current price.
 */
export async function describeTrade(_req: CallerRequest, p: PreparedRequest, ctx: ConnectorContext): Promise<TradeDescription> {
  // Unreachable today: the paper host's requests are writes, which are never described. Kept so a summary can never
  // say "live" for paper trading.
  const where = p.meta.host === "paper" ? "paper" : "live";
  const tail = `(${where}, profile ${String(p.meta.profile ?? ctx.profile)})`;
  const path = canonicalPath(p.path);
  const b = bodyFields(p);
  const trId = p.headers.tr_id ?? "";
  // Only parsed numbers and format-checked codes go into a summary; a raw send whose fields do not parse gets the plain one.
  const plain = (): TradeDescription => ({
    kind: path.includes("order") ? "order" : "other",
    summary: `${p.method} ${p.path} tr_id=${/^[A-Za-z0-9]{1,20}$/.test(trId) ? trId : "?"} ${tail}`,
  });
  if (path === ORDER_CASH) {
    const side = SIDE_OF[trId];
    const type = ORD_DVSN_NAME[b.ORD_DVSN ?? ""];
    const qty = positive(b.ORD_QTY);
    const code = b.PDNO ?? "";
    const price = type === "LIMIT" ? positive(b.ORD_UNPR) : undefined;
    if (side === undefined || type === undefined || qty === undefined || !STOCK_CODE.test(code) || (type === "LIMIT" && price === undefined)) return plain();
    const summary = `${side} ${qty} ${code} ${type}${price !== undefined ? ` @ ${price} KRW` : ""} ${tail}`;
    let amount: TradeDescription["amount"];
    if (price !== undefined) amount = { currency: "KRW", value: qty * price };
    else {
      const now = await currentPrice(code, ctx);
      if (now !== undefined) amount = { currency: "KRW", value: qty * now, estimated: true };
    }
    // The fields the line states; every other one (exchange, condition price, the masked account) shows under it.
    const covered = ["PDNO", "ORD_QTY", "ORD_DVSN", ...(price !== undefined ? ["ORD_UNPR"] : [])];
    return { kind: "order", summary, covered, ...(amount !== undefined ? { amount } : {}) };
  }
  if (path === ORDER_RVSECNCL) {
    const all = b.QTY_ALL_ORD_YN === "Y";
    const qty = positive(b.ORD_QTY);
    const no = b.ORGN_ODNO ?? "";
    if (!ORDER_NO.test(no) || (!all && qty === undefined)) return plain();
    const order = `order ${no}`;
    if (b.RVSE_CNCL_DVSN_CD === "02") {
      const covered = ["ORGN_ODNO", "RVSE_CNCL_DVSN_CD", ...(all ? ["QTY_ALL_ORD_YN"] : ["ORD_QTY"])];
      return { kind: "cancel", summary: `CANCEL ${all ? `${order} (all remaining)` : `${qty} of ${order}`} ${tail}`, covered };
    }
    if (b.RVSE_CNCL_DVSN_CD !== "01") return plain();
    const price = positive(b.ORD_UNPR);
    return {
      kind: "order",
      summary: `MODIFY ${order} to ${all ? "all remaining" : qty}${price !== undefined ? ` @ ${price} KRW` : ""} ${tail}`,
      covered: ["ORGN_ODNO", "RVSE_CNCL_DVSN_CD", ...(all ? ["QTY_ALL_ORD_YN"] : ["ORD_QTY"]), ...(price !== undefined ? ["ORD_UNPR"] : [])],
      ...(!all && qty !== undefined && price !== undefined ? { amount: { currency: "KRW", value: qty * price } } : {}),
    };
  }
  // Another trade (a raw send): its path and tr_id; every body field shows under it, the account fields masked.
  return plain();
}

/** For an order or cancel whose outcome is unknown: the kis_order_status call that finds it, from the day it was prepared. */
export function orderLookupHint(p: PreparedRequest): string {
  const path = canonicalPath(p.path);
  const base = { account: String(p.meta.profile ?? ""), start: String(p.meta.day ?? "") };
  const b = bodyFields(p);
  // Codes that do not have the expected form are left out of the call (the core's default step is used instead).
  if (path === ORDER_CASH && STOCK_CODE.test(b.PDNO ?? "")) {
    return `kis_order_status(${JSON.stringify({ account: base.account, symbol: b.PDNO, start: base.start })}) lists this account's orders of `
      + `${b.PDNO} since that day; KIS has no client order id, so look for this order (side, ord_qty, ord_unpr, ord_tmd) before sending it again.`;
  }
  if (path === ORDER_RVSECNCL && ORDER_NO.test(b.ORGN_ODNO ?? "")) {
    return `kis_order_status(${JSON.stringify({ account: base.account, order_no: b.ORGN_ODNO, start: base.start })}) shows the original order; `
      + `a cancel shows on that row as cncl_cfrm_qty (cancelled quantity) with rmn_qty 0 (its cncl_yn stays N; the cancel is a separate row with cncl_yn Y). Check them before sending the cancel again.`;
  }
  return "";
}

export const ORDER_INPUT: Record<string, InputField> = {
  symbol: { type: "string", required: true, description: "stock code (PDNO): 6 characters such as 005930, or an ETN code such as Q500001" },
  side: { type: "string", required: true, enum: ["buy", "sell"] },
  order_type: { type: "string", required: true, enum: ["limit", "market"], description: "limit (ORD_DVSN 00) or market (01)" },
  quantity: { type: ["integer", "string"], required: true, description: "number of shares, a whole positive number" },
  price: { type: ["integer", "string"], description: "limit price in KRW, a whole positive number; required for limit, not allowed for market" },
};

export const CANCEL_INPUT: Record<string, InputField> = {
  order_no: { type: "string", required: true, description: "the order number to cancel, as a string exactly as KIS returned it (ODNO of the order answer; ORGN_ODNO), e.g. \"0000117057\"" },
  order_org_no: { type: "string", required: true, description: "the KRX order organisation number of the order answer, as a string (KRX_FWDG_ORD_ORGNO), e.g. \"06010\"" },
  quantity: { type: ["integer", "string"], description: "shares to cancel (a partial cancel)" },
  all_remaining: { type: "boolean", description: "cancel all that remains (default true when quantity is not given)" },
};

export const STATUS_INPUT: Record<string, InputField> = {
  start: { type: "string", description: "first day (YYYY-MM-DD and other usual forms, Korea time); default end. At most 3 months back" },
  end: { type: "string", description: "last day; default today in Korea" },
  symbol: { type: "string", description: "only this stock code (PDNO; 6 characters, or an ETN code such as Q500001)" },
  order_no: { type: "string", description: "only this order number (ODNO), as a string exactly as KIS returned it" },
  params: { type: "object", description: "query parameters that replace the defaults, e.g. CCLD_DVSN 01 filled / 02 unfilled, SLL_BUY_DVSN_CD 01 sell / 02 buy, EXCG_ID_DVSN_CD ALL, CTX_AREA_FK100/CTX_AREA_NK100 to continue; never CANO, ACNT_PRDT_CD or the dates (use start and end)" },
  tr_cont: { type: "string", enum: ["N"], description: "Leave it out: all orders of the days are read, also when KIS sends them in parts. N, with the CTX_AREA_* values of an earlier answer in params, reads one part only" },
};
