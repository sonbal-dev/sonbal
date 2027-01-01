// kis_dividend_yield: Korean stocks by what they paid in dividends over a year against their last close. KIS's own
// "배당률 상위" counts against the par value (Samsung 4,601%), and a model that asked company by company compared 35.
import type { ConnectorContext } from "../../src/connectors/api.js";
import type { InputField } from "../../src/connectors/schema.js";
import { stockCodeOf } from "../../src/connectors/stock-name.js";
import type { Envelope } from "../../src/core/types.js";

type Row = Record<string, unknown>;
/** The market's rows at the last close on or before a day (datagokr_stock_price). */
export type CloseOn = (day: string) => Promise<{ env: Envelope; date: string; rows: Row[] } | undefined>;

export const DIVIDEND_YIELD: Record<string, InputField> = {
  market: { type: "string", enum: ["kospi", "kosdaq", "all"], default: "all", description: "kospi (코스피), kosdaq (코스닥) or both together" },
  min_cap_eok: { type: "number", default: 0, description: "Smallest market value in 억원: 10000 = 1조원 leaves the large companies only" },
  preferred: { type: "boolean", default: true, description: "false leaves out preferred shares (우선주)" },
  limit: { type: "integer", default: 20, description: "How many rows at most" },
};
export const DIVIDEND_YIELD_SAYS = "Korean stocks with the highest dividend yield (배당수익률 높은 종목, 고배당주 순위): all dividends with a record date in the last 12 months over the last close, for every listed stock. "
  + "Rows: rank, code, name, market, yield_pct, dividends_per_share (KRW, the year's sum), paid (each record date and amount), price, market_cap_eok; preferred: true marks preferred shares. The first call of a day takes about 20 s. "
  + "Past payments, not a forecast: a one-off special dividend counts too, so look at paid.";

const PATH = "/uapi/domestic-stock/v1/ksdinfo/dividend", TR = "HHKDB669102C0";
const AT_ONCE = 5, WEEKS = 53, PAGES_MOST = 300, KEEP_MS = 12 * 3600e3;
/** A split or a bonus issue makes last spring's dividend too large for today's price, a consolidation too small. */
const CHANGED = 1.3;
const compact = (t: number): string => new Date(t).toISOString().slice(0, 10).replaceAll("-", "");
const time = (day: string): number => Date.UTC(Number(day.slice(0, 4)), Number(day.slice(4, 6)) - 1, Number(day.slice(6)));

export interface Payment { day: string; kind: string; won: number }
let kept: { key: string; until: number; paid: Map<string, Payment[]> } | undefined;
export const forgetDividends = (): void => { kept = undefined; };

/** Every payment with a record date in the year up to `today`, by stock code; the failed envelope when a page cannot be had. */
async function yearOf(today: string, ctx: ConnectorContext): Promise<Map<string, Payment[]> | Envelope> {
  const key = `${ctx.profile}:${today}`;
  if (kept !== undefined && kept.key === key && kept.until > ctx.now()) return kept.paid;
  const end = time(today), start = compact(end - 364 * 864e5), paid = new Map<string, Payment[]>();
  let week = 0, failed: Envelope | undefined;
  const worker = async (): Promise<void> => {
    while (week < WEEKS && failed === undefined) {
      const last = end - week++ * 7 * 864e5, from = compact(last - 6 * 864e5), to = compact(last);
      if (to < start) continue;
      let after = "", ended = false;
      for (let page = 0; page < PAGES_MOST && failed === undefined && !ended; page++) {
        const env = await ctx.get("kis", PATH, {
          headers: { tr_id: TR, ...(after === "" ? {} : { tr_cont: "N" }) },
          params: { CTS: after, GB1: "0", F_DT: from < start ? start : from, T_DT: to, SHT_CD: "", HIGH_GB: "" },
        });
        if (!env.ok) { failed ??= env; return; }
        const list = (env.data as Row | null)?.output1, rows = Array.isArray(list) ? list as Row[] : [];
        for (const r of rows) {
          const won = Number(r.per_sto_divi_amt), code = String(r.sht_cd);
          if (won > 0) paid.set(code, [...(paid.get(code) ?? []), { day: String(r.record_date), kind: String(r.divi_kind), won }]);
        }
        const more = String((env.upstream as Row | undefined)?.tr_cont ?? "").trim(), end_ = rows.at(-1);
        if (!/^[FM]$/.test(more) || end_ === undefined) { ended = true; break; }
        after = `${String(end_.record_date)}${String(end_.sht_cd)}`;   // the next page begins after this record
      }
      // A sum of a part of the payments would look like a whole one.
      if (!ended) failed ??= { ok: false, cause: "upstream_error", error: `the list of dividends from ${from} to ${to} did not end after ${PAGES_MOST} pages, so the year cannot be added up` };
    }
  };
  await Promise.all(Array.from({ length: AT_ONCE }, worker));
  if (failed !== undefined) return failed;
  kept = { key, until: ctx.now() + KEEP_MS, paid };
  return paid;
}

/** The stocks by yield, and those left out because their number of shares changed too much for the sum to mean anything. */
export function byYield(now: readonly Row[], before: readonly Row[], paid: ReadonlyMap<string, readonly Payment[]>, o: { minCap: number; preferred: boolean }): { rows: Array<Row & { yield_pct: number }>; changed: Array<{ name: string; yield_pct: number }> } {
  const had = new Map(before.map((r) => [String(r.srtnCd), Number(r.lstgStCnt)])), rows: Array<Row & { yield_pct: number }> = [], changed: Array<{ name: string; yield_pct: number }> = [];
  for (const r of now) {
    const code = String(r.srtnCd), list = paid.get(code), price = Number(r.clpr), cap = Math.round(Number(r.mrktTotAmt) / 1e8), preferred = !code.endsWith("0");
    if (list === undefined || !(price > 0) || cap < o.minCap || (preferred && !o.preferred)) continue;
    const sum = Math.round(list.reduce((a, p) => a + p.won, 0) * 100) / 100, yield_pct = Math.round((sum / price) * 1e4) / 100;
    const times = Number(r.lstgStCnt) / (had.get(code) ?? Number(r.lstgStCnt));
    if (times >= CHANGED || times <= 1 / CHANGED) { changed.push({ name: String(r.itmsNm), yield_pct }); continue; }
    const says = [...list].sort((a, b) => a.day.localeCompare(b.day)).map((p) => `${p.day.slice(0, 4)}-${p.day.slice(4, 6)}-${p.day.slice(6)} ${p.kind} ${p.won.toLocaleString("en-US")}`).join(", ");
    rows.push({ code, name: r.itmsNm, market: r.mrktCtg, ...(preferred ? { preferred: true } : {}), yield_pct, dividends_per_share: sum, paid: says, price, market_cap_eok: cap });
  }
  rows.sort((a, b) => b.yield_pct - a.yield_pct);
  return { rows, changed: changed.sort((a, b) => b.yield_pct - a.yield_pct) };
}

export async function dividendYield(a: Record<string, unknown>, ctx: ConnectorContext, today: string, closeOn: CloseOn): Promise<Envelope> {
  const [last, before] = await Promise.all([closeOn(today), closeOn(compact(time(today) - 364 * 864e5))]);
  if (last === undefined || before === undefined) {
    return { ok: false, cause: "upstream_error", error: "the closing prices (datagokr_stock_price, 공공데이터포털) could not be read, and the yield needs them", next_steps: ['See why: describe("datagokr"). One company\'s dividends: get opendart /api/alotMatter.json.'] };
  }
  const paid = await yearOf(today, ctx);
  if (!(paid instanceof Map)) return paid;
  const { rows, changed } = byYield(last.rows, before.rows, paid, { minCap: Number(a.min_cap_eok), preferred: a.preferred !== false });
  const limit = Math.max(1, Number(a.limit)), data = rows.slice(0, limit).map((r, i) => ({ rank: i + 1, ...r })), lowest = rows[data.length - 1]?.yield_pct ?? 0;
  // Only those that would have stood in the list shown are worth naming.
  const hidden = changed.filter((c) => c.yield_pct >= lowest);
  const note = [
    `dividends with a record date in the 12 months to ${today} over the close of ${last.date}, before tax; ${rows.length} stocks paid one`,
    ...(hidden.length > 0 ? [`left out, as a split, bonus issue or other change of the number of shares makes old dividends and today's price not comparable: ${hidden.slice(0, 12).map((c) => c.name).join(", ")}${hidden.length > 12 ? ` and ${hidden.length - 12} more` : ""}`] : []),
  ].join("; ");
  return { ...last.env, data, note };
}

// ---- One stock's dividends ----

export const DIVIDENDS: Record<string, InputField> = {
  symbol: { type: "string", required: true, description: "6-digit stock code: 005930, or the company's name. A preferred share has its own (삼성전자우 005935)" },
  start: { type: "string", description: "First record date, YYYY-MM-DD. Default: 1 January of last year" },
  end: { type: "string", description: "Last record date, YYYY-MM-DD. Default: 31 December of this year" },
};
export const DIVIDENDS_SAYS = "What one Korean stock paid in dividends (배당금, 배당 기준일, 배당 지급일), newest first: record_date, kind (결산, 분기, 중간), won_per_share before tax, paid_on. Also those to come whose record date is set. One call; do not read filings for it. Which stocks pay most: kis_dividend_yield.";

const dashed = (v: unknown): string | null => { const d = String(v ?? "").replace(/\D/g, ""); return d.length === 8 && Number(d) > 0 ? `${d.slice(0, 4)}-${d.slice(4, 6)}-${d.slice(6)}` : null; };

/** The year's sum for a yield, when the days asked for hold the whole year. Left to the reader, a special dividend was dropped from it as an error. */
function yearSum(data: ReadonlyArray<{ record_date: string | null; won_per_share: number | null }>, today: string, from: string): string | undefined {
  const start = compact(time(today) - 364 * 864e5), last = dashed(today)!, first = dashed(start)!;
  const paid = data.filter((r) => r.won_per_share !== null && r.record_date !== null && r.record_date >= first && r.record_date <= last).map((r) => r.won_per_share!).reverse();
  if (from > start || paid.length === 0) return undefined;
  const sum = Math.round(paid.reduce((a, b) => a + b, 0) * 100) / 100, said = (n: number): string => n.toLocaleString("en-US");
  return `dividends with a record date in the 12 months to ${last}: ${said(sum)} won a share (${paid.map(said).join(" + ")}); the yield is this over the price. `
    + "These are the amounts paid: one much larger than the others is a special dividend and counts, say so beside the yield";
}

export async function dividends(a: Record<string, unknown>, ctx: ConnectorContext, today: string): Promise<Envelope> {
  const day = (v: unknown, otherwise: string): string => (v === undefined ? otherwise : String(v).replace(/\D/g, ""));
  const from = day(a.start, `${Number(today.slice(0, 4)) - 1}0101`), to = day(a.end, `${today.slice(0, 4)}1231`);
  if (from.length !== 8 || to.length !== 8 || from > to) return { ok: false, cause: "bad_request", error: "start and end are days, YYYY-MM-DD, start first; nothing was sent" };
  const at = await stockCodeOf(ctx, String(a.symbol).trim());
  if ("error" in at) return { ok: false, cause: "bad_request", ...at };
  a = { ...a, symbol: at.code };
  const env = await ctx.get("kis", PATH, { headers: { tr_id: TR }, params: { CTS: "", GB1: "0", F_DT: from, T_DT: to, SHT_CD: at.code, HIGH_GB: "" } });
  if (!env.ok) return env;
  const list = (env.data as Row | null)?.output1;
  const data = (Array.isArray(list) ? list as Row[] : []).map((r) => {
    const won = Number(r.per_sto_divi_amt), shares = Number(r.stk_divi_rate);
    return { record_date: dashed(r.record_date), name: r.isin_name, kind: r.divi_kind, won_per_share: won > 0 ? won : null, ...(shares > 0 ? { shares_pct: shares } : {}), paid_on: dashed(r.divi_pay_dt) };
  });
  const note = data.length === 0 ? `no dividend of ${String(a.symbol)} with a record date from ${dashed(from)} to ${dashed(to)}: check the code, or give an earlier start`
    : [
      yearSum(data, today, from),
      data.some((r) => r.won_per_share === null) ? "won_per_share null: the record date is set, the amount is not decided or not reported yet (or nothing was paid)" : undefined,
    ].filter((x) => x !== undefined).join("; ") || undefined;
  return { ...env, data, ...(note !== undefined ? { note } : {}) };
}
