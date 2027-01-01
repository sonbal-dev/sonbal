// opendart_key_accounts: the main accounts of one company's report. In a half-year or Q3 report DART gives two amounts for an
// income statement row, the latest three months and the year so far, and dates both "2026.01.01 ~ 2026.09.30"; the three
// months were read as nine. Here each amount says in its own name what it covers.
import type { ConnectorModule } from "../../src/connectors/api.js";
import { validateInput } from "../../src/connectors/input.js";
import type { InputField } from "../../src/connectors/schema.js";
import { wonInWords } from "../../src/core/amounts.js";
import { tool } from "../../src/connectors/helpers.js";
import { byCompany } from "./companies.js";
import { HOLDER_CHANGES, HOLDER_CHANGES_SAYS, holderChanges } from "./holders.js";
import { QUARTERS, QUARTERS_SAYS, quarters } from "./quarters.js";

/** What a caller also writes for a report. */
const REPORT_WORDS: Record<string, string> = {
  ...Object.fromEntries(["annual", "yearly", "year", "FY", "Q4", "4Q", "사업보고서", "연간", "4분기"].map((w) => [w, "11011"])),
  ...Object.fromEntries(["Q1", "1Q", "1분기", "1분기보고서"].map((w) => [w, "11013"])),
  ...Object.fromEntries(["half", "half year", "H1", "1H", "Q2", "2Q", "반기", "반기보고서", "2분기"].map((w) => [w, "11012"])),
  ...Object.fromEntries(["Q3", "3Q", "3분기", "3분기보고서"].map((w) => [w, "11014"])),
};

const INPUT: Record<string, InputField> = {
  corp_code: { type: "string", required: true, description: "The company: its 6-digit stock code (005930), its registered name (삼성전자, 현대자동차) or DART's 8-digit code." },
  year: { type: "string", required: true, description: "bsns_year, e.g. 2025 (2015 or later): the year the report's own period ends in. For a business year not ending in December (3월 결산) the annual report to March 2026 is under 2026" },
  report: { type: "string", default: "11011", enum: ["11013", "11012", "11014", "11011"], words: REPORT_WORDS, description: "reprt_code: 11013 Q1 (out by mid May), 11012 half year (mid August), 11014 Q3 (mid November), 11011 annual (end of March of the next year)" },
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
  rewrite: byCompany,
  tools: {
    quarters: tool(QUARTERS, QUARTERS_SAYS, quarters),
    holder_changes: tool(HOLDER_CHANGES, HOLDER_CHANGES_SAYS, holderChanges),
    key_accounts: {
      description: "Several quarters in a row (분기별 실적 추이): opendart_quarters, one call. Here: sales, operating profit, net income, assets, debt (매출액, 영업이익, 당기순이익, 자산총계...) of one company's quarterly, half-year or annual report. Rows: fs_div CFS consolidated (연결, the usual figure) or OFS separate (별도), sj_nm, account_nm, and the amounts in words under names that say what they cover: three_months (that quarter alone), year_so_far (since January), whole_year, at_period_end (balance sheet), each with the year before. Use these names; thstrm_amount and thstrm_dt are DART's own and mislead in Q2 and Q3 reports.",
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
