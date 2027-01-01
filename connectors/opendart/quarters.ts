// opendart_quarters: a company's sales and profit quarter by quarter. DART has no such list: one report has one quarter (and
// the same one a year before), and none has the fourth, which is the year less nine months. A model read 17 reports for
// eight quarters and did that sum by itself; five reports are enough.
import type { ConnectorContext } from "../../src/connectors/api.js";
import type { InputField } from "../../src/connectors/schema.js";
import { wonInWords } from "../../src/core/amounts.js";
import type { Envelope } from "../../src/core/types.js";

type Row = Record<string, unknown>;
export const QUARTERS: Record<string, InputField> = {
  corp_code: { type: "string", required: true, description: "The company: its 6-digit stock code (005930), its registered name (삼성전자, 현대자동차) or DART's 8-digit code." },
  quarters: { type: "integer", default: 8, description: "How many quarters up to the newest with a report, 1 to 24" },
  statement: { type: "string", default: "CFS", enum: ["CFS", "OFS"], words: { 연결: "CFS", consolidated: "CFS", 별도: "OFS", separate: "OFS" }, description: "CFS consolidated (연결, the usual figures), OFS separate (별도)" },
};
export const QUARTERS_SAYS = "Quarterly results of one Korean company in one call (분기 실적 추이): each quarter's sales, operating profit and net profit in won, the operating margin (영업이익률) and the change from the same quarter a year before, "
  + "the fourth quarter worked out as the year less nine months. From its filed reports: a result only announced (잠정실적) is not in it. For one report's other accounts (assets, debt) use opendart_key_accounts.";

/** SK's quarter was 19.1 trillion won here and 6.0 at Yahoo: both right, and nothing said which was which. */
const NET_PROFIT_IS = "of the whole group, with the part that belongs to other shareholders of its subsidiaries (비지배지분). The part of the company's own shareholders (지배주주순이익), which EPS and PER use, can be far smaller: yahoo_financials({symbol: \"<code>.KS\", period: \"quarterly\"}) has it as net_income (.KQ for KOSDAQ)";
const CODE = ["", "11013", "11012", "11014", "11011"] as const;
const ITEMS = { revenue: /^(?:매출액|수익\(매출액\)|영업수익)/, operating_profit: /^영업이익/, net_profit: /^(?:연결)?당기순이익/ } as const;
type Item = keyof typeof ITEMS;
const NAMES: Record<Item, string> = { revenue: "매출", operating_profit: "영업이익", net_profit: "순이익" };
/**
 * A quarter is counted as i = year * 4 + q - 1, the year being the one its business year begins in. It begins 3i months
 * (and those the business year is shifted by) after the year 0. DART's bsns_year is the year a report's own period ends in:
 * of a business year from April to March the reports of nine months are under 2025, its annual report under 2026.
 */
const shift = (monthEnd: number): number => monthEnd % 12;
const beginsAt = (i: number, monthEnd: number): number => i * 3 + shift(monthEnd);
const month = (n: number): string => `${Math.floor(n / 12)}-${String((n % 12) + 1).padStart(2, "0")}`;
const label = (i: number, monthEnd: number): string => (monthEnd === 12 ? `${Math.floor(i / 4)}Q${(i % 4) + 1}` : `${month(beginsAt(i, monthEnd))}~${month(beginsAt(i, monthEnd) + 2)} (Q${(i % 4) + 1})`);
const amount = (v: unknown): number | undefined => { const s = String(v ?? "").replaceAll(",", "").trim(); return /^-?\d+$/.test(s) ? Number(s) : undefined; };
const pct = (now: number | undefined, before: number | undefined): number | null => (now === undefined || before === undefined || before <= 0 ? null : Number(((now / before - 1) * 100).toFixed(2)));

export async function quarters(a: Row, ctx: ConnectorContext): Promise<Envelope> {
  const want = Math.min(24, Math.max(1, Number(a.quarters))), notes: string[] = [];
  let env: Envelope | undefined, failed: Envelope | undefined, statement = String(a.statement), monthEnd = 12, learned = false, moved = false, currency = "KRW";
  const say = (i: number): string => label(i, monthEnd);
  const quarter = new Map<string, number>(), soFar = new Map<string, number>(), year = new Map<string, number>(), told_in = new Map<string, number>(), asked = new Map<number, Promise<boolean>>();
  const put = (m: Map<string, number>, i: number, item: string, v: unknown): void => { const n = amount(v), k = `${i} ${item}`; if (n !== undefined && !m.has(k)) m.set(k, n); };

  /** Reads one report once: its quarter (the year for the fourth) and those of the years before that stand beside it. */
  const read = (i: number): Promise<boolean> => {
    const y = Math.floor(i / 4), q = (i % 4) + 1;
    let p = asked.get(i);
    if (p === undefined) asked.set(i, p = (async () => {
      const got = await ctx.get("opendart", "/api/fnlttSinglAcnt.json", { params: { corp_code: String(a.corp_code), bsns_year: String(Math.floor((beginsAt(i, monthEnd) + 2) / 12)), reprt_code: CODE[q]! } });
      const list = (got.data as { list?: unknown } | null | undefined)?.list;
      if (!Array.isArray(list)) { if (!got.ok && got.cause !== "no_data" && !JSON.stringify(got).includes("013")) failed ??= got; return false; }
      env ??= got;
      const rows = list as Row[];
      if (!rows.some((r) => r.fs_div === statement)) {
        const other = statement === "CFS" ? "OFS" : "CFS";
        if (!rows.some((r) => r.fs_div === other)) return false;
        notes.push(`no ${statement === "CFS" ? "consolidated (연결)" : "separate (별도)"} accounts in its reports: these are the ${other === "OFS" ? "separate (별도)" : "consolidated (연결)"} ones`);
        statement = other;
      }
      // Which months a business year has is told by the reports only; a report of other months than asked for is not used.
      const span = rows.map((r) => /^\s*(\d{4})\.(\d{2})\.\d{2}\s*~\s*(\d{4})\.(\d{2})/.exec(String(r.thstrm_dt ?? ""))).find((m) => m !== null);
      if (span) {
        const begins = Number(span[1]) * 12 + Number(span[2]) - 1, ends = Number(span[3]) * 12 + Number(span[4]) - 1;
        if (!learned) { learned = true; if (begins % 12 !== shift(monthEnd)) { monthEnd = begins % 12 || 12; moved = true; return false; } }
        if (begins !== beginsAt(y * 4, monthEnd) || ends !== beginsAt(i, monthEnd) + 2) return false;
      }
      for (const [item, name] of Object.entries(ITEMS)) {
        const r = rows.find((x) => x.fs_div === statement && x.sj_div !== "BS" && name.test(String(x.account_nm ?? "").replace(/\s/g, "")));
        if (r === undefined) continue;
        if (typeof r.currency === "string" && r.currency.trim() !== "") currency = r.currency.trim();
        if (q === 4) {
          for (const [back, k] of [[0, "thstrm_amount"], [1, "frmtrm_amount"], [2, "bfefrmtrm_amount"]] as const) { put(year, y - back, item, r[k]); put(told_in, i, `year ${y - back} ${item}`, r[k]); }
        } else {
          for (const [back, k] of [[0, "thstrm"], [1, "frmtrm"]] as const) {
            put(quarter, i - back * 4, item, r[`${k}_amount`]);
            const sum = r[q === 1 ? `${k}_amount` : `${k}_add_amount`];
            put(soFar, i - back * 4, item, sum); put(told_in, i, `nine ${y - back} ${item}`, sum);
          }
        }
      }
      return true;
    })());
    return p;
  };

  // The newest quarter with a report: the one just ended may be filed 45 days later, the fourth 90.
  const now = new Date(ctx.now() + 9 * 36e5), newest = (): number => Math.floor((now.getUTCFullYear() * 12 + now.getUTCMonth() - shift(monthEnd)) / 3) - 1;
  let ended = newest(), last = ended;
  while (last > ended - 4 && failed === undefined && !(await read(last))) {
    // The first report told that the business year is not the calendar's: the quarters are counted anew.
    if (moved) { moved = false; asked.clear(); last = ended = newest(); } else last--;
  }
  if (failed !== undefined) return failed;
  if (last === ended - 4) return { ok: true, data: [], note: "no periodic report of the last year has key accounts: the company may file none (unlisted or small), or be named wrongly. opendart_filings lists what it filed." };
  if (last < ended) notes.push(`${say(ended)} has no report yet (45 days after a quarter's end, 90 after a year's): results announced before it (잠정실적) are in opendart_filings`);

  /** The report a year on has this quarter too, as it was restated; its own report when there is none. */
  const from = async (i: number): Promise<void> => { if (!(i + 4 <= last && await read(i + 4))) await read(i); };
  const has = (m: Map<string, number>, i: number): boolean => Object.keys(ITEMS).some((k) => m.has(`${i} ${k}`));
  const rows: number[] = [], restated: string[] = [];
  /** Finds one quarter's figures, reading what reports that takes. */
  const find = async (i: number): Promise<void> => {
    if (i % 4 === 3) {
      // The year and its nine months out of reports of one business year: LG Chem restated nine months of 2025 in 2026 (34.7 to
      // 36.0 trillion won), and taken from the year as first reported they left a fourth quarter of 9.9 where it was 11.2 (2027-01-01).
      const y = Math.floor(i / 4);
      for (const r of [y + 1, y]) {
        if (r * 4 + 3 > last || !(await read(r * 4 + 3)) || !(await read(r * 4 + 2))) continue;
        for (const item of Object.keys(ITEMS)) {
          const all = told_in.get(`${r * 4 + 3} year ${y} ${item}`), nine = told_in.get(`${r * 4 + 2} nine ${y} ${item}`);
          if (all !== undefined && nine !== undefined) quarter.set(`${i} ${item}`, all - nine);
        }
        if (!has(quarter, i)) continue;
        const later = (y + 1) * 4 + 2, was = told_in.get(`${y * 4 + 2} nine ${y} revenue`), is = told_in.get(`${later} nine ${y} revenue`);
        if (r === y && was !== undefined && is !== undefined && was > 0 && Math.abs(is / was - 1) > 0.005) restated.push(`${say(i)}: the company later restated the nine months before it (revenue ${wonInWords(was) ?? was} became ${wonInWords(is) ?? is}). The first three quarters of that year are as restated, this one as first reported, so the four do not add up to the year`);
        return;
      }
      if (!has(year, Math.floor(i / 4))) await from(i);
      if (!has(soFar, i - 1)) await from(i - 1);
      for (const item of Object.keys(ITEMS)) {
        const y = year.get(`${Math.floor(i / 4)} ${item}`), nine = soFar.get(`${i - 1} ${item}`);
        if (y !== undefined && nine !== undefined) quarter.set(`${i} ${item}`, y - nine);
      }
    } else if (!has(quarter, i)) await from(i);
  };
  for (let i = last; i > last - want && failed === undefined; i--) {
    await find(i);
    if (has(quarter, i)) rows.unshift(i);
  }
  if (failed !== undefined && rows.length === 0) return failed;
  if (failed !== undefined) notes.push(`older quarters could not be read: ${String((failed as Envelope).error ?? "the provider failed")}`);
  const gaps = Array.from({ length: want }, (_, k) => last - want + 1 + k).filter((i) => !rows.includes(i));
  if (gaps.length > 0 && failed === undefined) notes.push(`No figures for: ${gaps.map(say).join(", ")} (no periodic report with key accounts then), so the rows are not consecutive or fewer than asked`);
  // The same quarters a year before, which the growth is worked out from: up to four more reports. Without them the older half
  // of the rows had no growth, and a model told its user that there was nothing to compare with.
  const told = failed;
  await Promise.all(rows.filter((i) => !has(quarter, i - 4)).map((i) => find(i - 4)));
  failed = told;
  notes.push(...restated.filter((x) => rows.some((i) => x.startsWith(`${say(i)}:`))));
  if (monthEnd !== 12) notes.push(`its business year ends in month ${monthEnd}: quarter names the months, and Q1 is the first three months of that business year`);
  const data = rows.map((i) => {
    const v = (item: Item, back = 0): number | undefined => quarter.get(`${i - back} ${item}`);
    const sales = v("revenue"), profit = v("operating_profit");
    const words = (Object.keys(ITEMS) as Item[]).flatMap((k) => { const n = v(k); return n === undefined ? [] : [`${NAMES[k]} ${currency === "KRW" ? wonInWords(n) ?? n : `${n} ${currency}`}`]; });
    return {
      quarter: say(i), revenue: sales ?? null, operating_profit: profit ?? null, net_profit: v("net_profit") ?? null,
      operating_margin_pct: sales === undefined || profit === undefined || sales <= 0 ? null : Number(((profit / sales) * 100).toFixed(2)),
      revenue_yoy_pct: pct(sales, v("revenue", 4)), operating_profit_yoy_pct: pct(profit, v("operating_profit", 4)), in_words: words.join(", "),
    };
  });
  return { ...env!, ok: true, data, unit: currency === "KRW" ? "won" : currency, statement: statement === "CFS" ? "consolidated (연결)" : "separate (별도)", ...(statement === "CFS" ? { net_profit_is: NET_PROFIT_IS } : {}), ...(notes.length > 0 ? { note: notes.join(". ") } : {}) };
}
