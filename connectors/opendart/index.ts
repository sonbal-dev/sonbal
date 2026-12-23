// opendart_key_accounts: the main accounts of one company's report. In a half-year or Q3 report DART gives two amounts for an
// income statement row, the latest three months and the year so far, and dates both "2026.01.01 ~ 2026.09.30"; the three
// months were read as nine. Here each amount says in its own name what it covers.
import type { ConnectorModule } from "../../src/connectors/api.js";
import { validateInput } from "../../src/connectors/input.js";
import type { InputField } from "../../src/connectors/schema.js";
import { wonInWords } from "../../src/core/amounts.js";

const INPUT: Record<string, InputField> = {
  corp_code: { type: "string", pattern: "^\\d{8}$", required: true, description: "DART 8-digit company code, not the stock code. To find it from the 6-digit stock code, one call: opendart_filings({type: \"A\", start: \"20261101\", end: \"20261130\", all: true, max_pages: 40, where: {stock_code: \"323410\"}, fields: [\"corp_code\", \"corp_name\"]}) (November has the Q3 report of every listed company; where: {corp_name: \"카카오뱅크\"} for the exact name)." },
  year: { type: "string", required: true, description: "bsns_year, e.g. 2025 (2015 or later)" },
  report: { type: "string", default: "11011", enum: ["11013", "11012", "11014", "11011"], description: "reprt_code: 11013 Q1 (out by mid May), 11012 half year (mid August), 11014 Q3 (mid November), 11011 annual (end of March of the next year)" },
  item: { type: "string", description: "Only this row, by its Korean name: 매출액, 영업이익, 당기순이익, 자산총계, 부채총계, 자본총계. Leave it out for all rows." },
};

type Row = Record<string, unknown>;
const text = (v: unknown): string => (typeof v === "string" ? v.trim() : "");

/** A row with its amounts in words, each under a name that says what it covers. The provider's own keys stay as they are. */
export function named(row: Row): Row {
  const currency = text(row.currency);
  const say = (v: unknown): string | undefined => (text(v) === "" ? undefined : currency === "" || currency === "KRW" ? wonInWords(v) : `${text(v)} ${currency}`);
  const add = (o: Record<string, string | undefined>): Row => ({ ...row, ...Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined)) });
  const now = say(row.thstrm_amount), before = say(row.frmtrm_amount);
  const end = /~\s*(\d{4})\.(\d{2})\.\d{2}/.exec(text(row.thstrm_dt));
  if (end === null) return add({ at_period_end: now, at_end_of_last_year: before });
  if (row.reprt_code === "11012" || row.reprt_code === "11014") {
    const last = Number(end[2]), from = ((last + 9) % 12) + 1;
    return add({
      three_months: now === undefined ? undefined : `${now} (month ${from} to ${last} only)`, three_months_a_year_before: before,
      year_so_far: say(row.thstrm_add_amount), year_so_far_a_year_before: say(row.frmtrm_add_amount),
    });
  }
  return add(row.reprt_code === "11013" ? { three_months: now, three_months_a_year_before: before } : { whole_year: now, year_before: before });
}

const bare = (v: unknown): string => text(v).replace(/\s/g, "");

/** The rows whose name holds `item`, or all of them when none does (`missed`). */
export function pick(rows: Row[], item: string): { rows: Row[]; missed: boolean } {
  const want = bare(item);
  const kept = want === "" ? rows : rows.filter((r) => bare(r.account_nm).includes(want));
  return kept.length > 0 ? { rows: kept, missed: false } : { rows, missed: true };
}

export const opendart: ConnectorModule = {
  tools: {
    key_accounts: {
      description: "Sales, operating profit, net income, assets, debt (매출액, 영업이익, 당기순이익, 자산총계...) of one company's quarterly, half-year or annual report. Rows: fs_div CFS consolidated (연결, the usual figure) or OFS separate (별도), sj_nm, account_nm, and the amounts in words under names that say what they cover: three_months (that quarter alone), year_so_far (since January), whole_year, at_period_end (balance sheet), each with the year before. Use these names; thstrm_amount and thstrm_dt are DART's own and mislead in Q2 and Q3 reports.",
      input: INPUT,
      account_as: "item",
      async handler(args, ctx) {
        const v = validateInput(INPUT, args);
        if (!v.ok) return { ok: false, cause: "bad_request", error: v.errors.join("; ") };
        const env = await ctx.get("opendart", "/api/fnlttSinglAcnt.json", { params: { corp_code: String(v.value.corp_code), bsns_year: String(v.value.year), reprt_code: String(v.value.report) } });
        if (!env.ok) return env;
        const list = (env.data as { list?: unknown } | null)?.list;
        if (!Array.isArray(list)) return env;
        const item = text(v.value.item);
        const { rows, missed } = pick(list.map((r) => named(r as Row)), item);
        return { ...env, data: rows, ...(missed && rows.length > 0 ? { note: `no row is named ${item}; these are all the rows of the report (account_nm)` } : {}) };
      },
    },
  },
};
