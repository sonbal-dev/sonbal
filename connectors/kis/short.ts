// kis_short_sale: one stock's short selling (공매도) by day. The list row behind it was only found by its exact name, so a
// model that asked "삼성전자 공매도" ended at a portal page that divides the short volume of two exchanges by the volume of one.
import type { ConnectorContext } from "../../src/connectors/api.js";
import { bad } from "../../src/connectors/helpers.js";
import type { InputField } from "../../src/connectors/schema.js";
import { withAmounts } from "../../src/core/amounts.js";
import { parseDay } from "../../src/core/annotate.js";
import type { Envelope } from "../../src/core/types.js";
import { officialClose, saysClose } from "../../src/connectors/krx-day.js";
import { stockCodeOf } from "../../src/connectors/stock-name.js";
import { annotate, compact, DAY_MS, KST, type Params, todayKst } from "./common.js";

export const SHORT_SALE: Record<string, InputField> = {
  symbol: { type: "string", required: true, description: "6-digit stock code (005930), or the company's name" },
  start: { type: "string", description: "first day, YYYY-MM-DD; default 30 days before end. At most 100 trading days come back, the newest" },
  end: { type: "string", description: "last day; default today in Korea" },
};
export const SHORT_SALE_SAYS = "Short selling (공매도) of one Korean stock by day, newest first: date, close, volume (all shares traded), short_volume (shares sold short), "
  + "short_pct (공매도 비중: short_volume / volume in %), short_value (KRW), short_value_pct. KRX trades only, without the second exchange Nextrade. "
  + "The balance still open (공매도 잔고) is not here. Which stocks are sold short most: kis_ranking({by: \"short_sale\"}). Needs no account.";

const PATH = "/uapi/domestic-stock/v1/quotations/daily-short-sale", MOST = 100;

export async function shortSale(a: Params, ctx: ConnectorContext): Promise<Envelope> {
  const at = await stockCodeOf(ctx, String(a.symbol).trim());
  if ("error" in at) return { ok: false, cause: "bad_request", ...at };
  const symbol = at.code;
  const end = a.end !== undefined ? parseDay(String(a.end)) : todayKst(ctx);
  const start = a.start !== undefined ? parseDay(String(a.start)) : new Date(Date.parse(end) - 30 * DAY_MS).toISOString().slice(0, 10);
  const env = await ctx.get("kis", PATH, {
    headers: { tr_id: "FHPST04830000" }, cacheTtl: 60,
    params: { FID_COND_MRKT_DIV_CODE: "J", FID_INPUT_ISCD: symbol.toUpperCase(), FID_INPUT_DATE_1: compact(start), FID_INPUT_DATE_2: compact(end) },
  });
  if (!env.ok) return env;
  const raw = (env.data as { output2?: Record<string, string>[] } | undefined)?.output2 ?? [];
  // An unknown code is answered with one empty row for every trading day.
  const data = raw.filter((r) => r.stck_bsop_date).map((r) => ({
    date: r.stck_bsop_date!.replace(/^(\d{4})(\d\d)(\d\d)$/, "$1-$2-$3"), close: Number(r.stck_clpr), volume: Number(r.acml_vol),
    short_volume: Number(r.ssts_cntg_qty), short_pct: Number(r.ssts_vol_rlim), short_value: Number(r.ssts_tr_pbmn), short_value_pct: Number(r.ssts_tr_pbmn_rlim),
  }));
  const note = data.length === 0
    ? `KIS has no short selling of ${symbol} from ${start} to ${end}: check the code (6 digits, a stock listed in Korea) and that the days are trading days.`
    : data.length >= MOST && data.at(-1)!.date > start ? `KIS gives ${MOST} trading days at most: for the days before ${data.at(-1)!.date} call again with end set to the day before it.` : undefined;
  const said = annotate({ ...env, data, ...(note ? { note } : {}) }, {
    asOf: { latest_bar: data[0]?.date.replaceAll("-", "") ?? null, timezone: KST }, frequency: "daily", unit: "shares; close and short_value in KRW; short_pct and short_value_pct in %",
  });
  const newest = data[0], official = newest !== undefined ? await officialClose(ctx, symbol.toUpperCase()) : undefined;
  return official !== undefined && official.date === newest!.date ? saysClose(said, ctx, { code: symbol.toUpperCase(), price: newest!.close }) : said;
}

/** The stocks sold short most on the last trading day (kis_ranking by short_sale). market: KIS's code of KOSPI, KOSDAQ or both. */
export async function shortRanking(market: string, limit: number, ctx: ConnectorContext): Promise<Envelope> {
  // fid_input_cnt_1 is how many days before the last one are added to it: 0 is one day, 1 the sum of two (checked 2026-12-26).
  const env = await ctx.get("kis", "/uapi/domestic-stock/v1/ranking/short-sale", {
    headers: { tr_id: "FHPST04820000" }, cacheTtl: 60,
    params: {
      fid_cond_mrkt_div_code: "J", fid_cond_scr_div_code: "20482", fid_input_iscd: market, fid_period_div_code: "D", fid_input_cnt_1: "0",
      fid_trgt_exls_cls_code: "0", fid_trgt_cls_code: "0", fid_aply_rang_prc_1: "0", fid_aply_rang_prc_2: "0", fid_aply_rang_vol: "0",
    },
  });
  if (!env.ok) return env;
  const output = (env.data as { output?: Record<string, string>[] } | undefined)?.output ?? [];
  const rows = [...output].sort((a, b) => Number(b.ssts_cntg_qty) - Number(a.ssts_cntg_qty)).slice(0, limit).map((r, i) => ({
    rank: i + 1, code: r.mksc_shrn_iscd, name: r.hts_kor_isnm, short_volume: Number(r.ssts_cntg_qty), short_pct: Number(r.ssts_vol_rlim), short_value: Number(r.ssts_tr_pbmn),
    price: Number(r.stck_prpr), change_pct: Number(r.prdy_ctrt), volume: Number(r.acml_vol),
  }));
  // Only one row of the answer carries the day.
  const day = output.map((r) => String(r.stnd_date2)).find((d) => /^\d{8}$/.test(d))?.replace(/^(\d{4})(\d\d)(\d\d)$/, "$1-$2-$3");
  const note = rows.length === 0 ? "KIS has no short selling to rank now: try again after the market opens"
    : `short selling of ${day ?? "the last trading day"}, the most shares first; short_pct is its share of the day's volume. Not the open balance (공매도 잔고), which KIS does not give${market === "0000" ? "; KOSPI and KOSDAQ are mixed and the rows do not say which: ask for one of them" : ""}`;
  return saysClose(annotate({ ...env, data: withAmounts(rows, { short_value: 1 }), note }, {
    asOf: { latest_bar: day?.replaceAll("-", "") ?? null, timezone: KST }, frequency: "daily", unit: "shares; price and short_value in KRW; short_pct and change_pct in %",
  }), ctx);
}
