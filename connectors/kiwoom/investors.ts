// kiwoom_investor_ranking: which stocks one kind of investor bought or sold most over a period (ka10058). Without it a
// model asked the daily numbers of some fifty stocks one by one and named the wrong five.
// The provider counts shares in hundreds and money in millions of won (checked against KIS for one stock, 2026-12-25).
import type { ConnectorContext } from "../../src/connectors/api.js";
import type { InputField } from "../../src/connectors/schema.js";
import { wonInWords } from "../../src/core/amounts.js";
import { SonbalError } from "../../src/core/types.js";
import type { Envelope } from "../../src/core/types.js";

const INVESTORS = {
  foreign: "9000", institution: "9999", individual: "8000", pension: "6000", securities: "1000", investment_trust: "3000", private_fund: "3100",
  insurance: "2000", bank: "4000", other_corporation: "7100",
} as const;
const KOREAN: Record<keyof typeof INVESTORS, string> = {
  foreign: "외국인", institution: "기관", individual: "개인", pension: "연기금", securities: "금융투자", investment_trust: "투신", private_fund: "사모", insurance: "보험", bank: "은행", other_corporation: "기타법인",
};
const MARKETS = { all: "000", kospi: "001", kosdaq: "101" } as const;

export const INVESTOR_RANKING: Record<string, InputField> = {
  investor: { type: "string", default: "foreign", enum: Object.keys(INVESTORS), description: "foreign 외국인, institution 기관 전체, individual 개인, pension 연기금, securities 금융투자, investment_trust 투신, private_fund 사모, insurance 보험, bank 은행, other_corporation 기타법인" },
  from: { type: "string", pattern: "^\\d{8}$", required: true, description: "First day, YYYYMMDD (for a week, its Monday)" },
  to: { type: "string", pattern: "^\\d{8}$", description: "Last day, YYYYMMDD; today when left out" },
  market: { type: "string", default: "all", enum: Object.keys(MARKETS), description: "all 코스피 and 코스닥, kospi 코스피, kosdaq 코스닥" },
  side: { type: "string", default: "buy", enum: ["buy", "sell"], description: "buy: bought most, net (순매수). sell: sold most, net (순매도)." },
  venue: { type: "string", default: "all", enum: ["all", "krx"], description: "all: trades on KRX and on Nextrade (넥스트레이드, NXT) together. krx: KRX alone, as KIS, Naver and most news count" },
  funds: { type: "boolean", default: false, description: "true: ETFs and ETNs too. Left out, only companies' shares are ranked." },
  count: { type: "integer", default: 10, description: "How many stocks, 1 to 100 (fewer when many of the first 100 are ETFs)" },
};
export const INVESTOR_RANKING_SAYS = "Which stocks foreigners, institutions, individuals or pension funds bought or sold most, net, over any period: 외국인 순매수 상위, 기관이 많이 산 종목, 연기금 순매도 순위 (a day, this week, a month, this year). "
  + 'Example: {"investor": "foreign", "from": "20261221", "to": "20261224", "market": "kospi"}. Rows: rank, code, name, net_shares, net_krw (won), net_amount (the same in words), average_price (Kiwoom\'s estimate of what they paid), price. For one stock day by day (30 days, KRX alone): get({"connector": "kis", "path": "/uapi/domestic-stock/v1/quotations/inquire-investor", "params": {"FID_COND_MRKT_DIV_CODE": "J", "FID_INPUT_ISCD": "005930"}, "headers": {"tr_id": "FHKST01010900"}}): frgn_ntby_qty foreign, orgn_ntby_qty institutions, prsn_ntby_qty individuals.';

type Row = Record<string, unknown>;
const num = (v: unknown): number => Number(String(v ?? "").replace(/^\+/, ""));
const rowsIn = (env: Envelope, key: string): Row[] => {
  const v = (env.data as Row | null)?.[key];
  return Array.isArray(v) ? v as Row[] : [];
};
/** Korea's day, YYYYMMDD. */
const today = (now: number): string => new Date(now + 9 * 3600e3).toISOString().slice(0, 10).replaceAll("-", "");

export async function investorRanking(a: Record<string, unknown>, ctx: ConnectorContext): Promise<Envelope> {
  const day = today(ctx.now()), from = String(a.from), to = a.to === undefined || String(a.to) > day ? day : String(a.to);
  if (from > to) throw new SonbalError("bad_request", `kiwoom: from (${from}) is after ${a.to === undefined || String(a.to) > day ? `today (${day})` : `to (${to})`}; nothing was sent.`);
  const count = Number(a.count);
  if (count < 1 || count > 100) throw new SonbalError("bad_request", "kiwoom: count must be 1 to 100; nothing was sent.");
  const ask = (id: string, params: Record<string, string>): Promise<Envelope> => ctx.get("kiwoom", "/api/dostk/stkinfo", { headers: { "api-id": id }, params });
  const market = a.market as keyof typeof MARKETS, companiesOnly = a.funds !== true;
  const [env, listed] = await Promise.all([
    ask("ka10058", { strt_dt: from, end_dt: to, trde_tp: a.side === "sell" ? "1" : "2", mrkt_tp: MARKETS[market], invsr_tp: INVESTORS[a.investor as keyof typeof INVESTORS], stex_tp: a.venue === "krx" ? "1" : "3" }),
    // Every listing of the KOSPI market with its kind; ETFs and ETNs are listed only there.
    companiesOnly && market !== "kosdaq" ? ask("ka10099", { mrkt_tp: "0" }) : undefined,
  ]);
  if (!env.ok) return env;
  const code = (r: Row): string => String(r.stk_cd ?? "").replace(/_[A-Z]+$/, "");
  const funds = new Set(listed?.ok ? rowsIn(listed, "list").filter((r) => /^(?:ETF|ETN)$/.test(String(r.marketName))).map((r) => String(r.code)) : []);
  const all = rowsIn(env, "invsr_daly_trde_stk"), kept = all.filter((r) => !funds.has(code(r)));
  const data = kept.slice(0, count).map((r, i) => {
    const krw = num(r.netslmt_amt) * 1e6;
    return { rank: i + 1, code: code(r), name: r.stk_nm, net_shares: num(r.netslmt_qty) * 100, net_krw: krw, net_amount: wonInWords(krw), average_price: num(r.prsm_avg_pric), price: Math.abs(num(r.cur_prc)) };
  });
  const note = [
    `Most ${a.side === "sell" ? "sold" : "bought"}, net, by ${String(a.investor)} (${KOREAN[a.investor as keyof typeof INVESTORS]}), ${from} to ${to}, days without trading not counted; ${a.venue === "krx" ? "trades on KRX alone" : "trades on KRX and Nextrade (NXT) together, so not the same numbers as a source that counts KRX alone (venue: krx)"}; a period with no trading day at all gives the last trading day before it`,
    ...(listed !== undefined && !listed.ok ? ["the list of ETFs could not be read, so ETFs and ETNs are among these"] : all.length > kept.length ? [`${all.length - kept.length} ETFs and ETNs left out (funds: true keeps them)`] : []),
  ].join("; ");
  return { ...env, data, note };
}
