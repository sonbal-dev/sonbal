// nagerdate_holidays: for Korea the source leaves out a holiday that falls on a weekend and gives only its substitute
// day (설날 2027 is Sunday 7 February, and the source has the 6th, 8th and 9th), so whoever counts days from its rows
// gets the holiday wrong. The holiday's own days are put back and every substitute day is named as one.
import type { ConnectorModule } from "../../src/connectors/api.js";
import { validateInput } from "../../src/connectors/input.js";
import type { InputField } from "../../src/connectors/schema.js";
import { lunarTool } from "./lunar.js";

const INPUT: Record<string, InputField> = {
  country: { type: "string", pattern: "^[A-Za-z]{2}$", required: true, description: "ISO alpha-2 code, e.g. KR, JP, VN, US" },
  year: { type: "integer", required: true, description: "Four digits, e.g. 2027" },
};
const FIELDS = ["date", "localName", "name", "global", "counties", "types"];
const DAY = 864e5;
const iso = (t: number): string => new Date(t).toISOString().slice(0, 10);
const LUNAR = new Intl.DateTimeFormat("en-u-ca-dangi", { month: "numeric", day: "numeric", timeZone: "UTC" });
/** Korean holidays of a fixed date that get a substitute day, by the source's name. */
const FIXED: Record<string, string> = { "3·1절": "03-01", 어린이날: "05-05", 제헌절: "07-17", 광복절: "08-15", 개천절: "10-03", 한글날: "10-09", 크리스마스: "12-25" };

/** The day of the Korean lunar calendar in this solar year, in milliseconds. */
function lunar(year: number, day: string): number | undefined {
  for (let t = Date.UTC(year, 0, 1); t < Date.UTC(year + 1, 0, 1); t += DAY) if (LUNAR.format(t) === day) return t;
  return undefined;
}

type Row = Record<string, unknown>;
export function koreanDays(rows: readonly Row[], year: number): Row[] {
  const own = new Map<string, Set<string>>(Object.entries(FIXED).map(([n, d]) => [n, new Set([`${year}-${d}`])]));
  for (const [name, day] of [["설날", "1/1"], ["추석", "8/15"]] as const) {
    const t = lunar(year, day);
    if (t !== undefined) own.set(name, new Set([iso(t - DAY), iso(t), iso(t + DAY)]));
  }
  const buddha = lunar(year, "4/8");
  if (buddha !== undefined) own.set("부처님 오신 날", new Set([iso(buddha)]));
  const out: Row[] = rows.map((r) => {
    const days = own.get(String(r.localName));
    return days === undefined || days.has(String(r.date)) ? r : { ...r, localName: `${String(r.localName)} 대체공휴일`, name: `${String(r.name)} (substitute day off)` };
  });
  for (const [name, days] of own) {
    const like = rows.find((r) => r.localName === name);
    if (like === undefined) continue;   // not a holiday that year
    for (const date of days) if (!rows.some((r) => r.date === date && r.localName === name)) out.push({ ...like, date });
  }
  return out.sort((a, b) => String(a.date).localeCompare(String(b.date)));
}

const WEEKDAY = ["일", "월", "화", "수", "목", "금", "토"];
/** 설날 and 추석 in a sentence, with the day itself and the days off around it: rows alone were counted wrong. */
export function koreanFeasts(rows: readonly Row[], year: number): string {
  const said = (d: string): string => `${d} (${WEEKDAY[new Date(`${d}T00:00:00Z`).getUTCDay()]})`;
  return ([["설날", "1/1"], ["추석", "8/15"]] as const).flatMap(([name, day]) => {
    const t = lunar(year, day), off = rows.filter((r) => String(r.localName).startsWith(name)).map((r) => String(r.date)).sort();
    return t === undefined || off.length === 0 ? [] : [`${name} itself is ${said(iso(t))}; days off ${said(off[0]!)} to ${said(off[off.length - 1]!)}`];
  }).join(". ");
}

export const nagerdate: ConnectorModule = {
  tools: {
    lunar: lunarTool,
    holidays: {
      description: "Public holidays of a country in a year (date, local name, English name, whether nationwide, regions for regional ones). Korea: every day of 설날 and 추석 and each substitute day (대체공휴일) is its own row. Use it for any question about a holiday's date, also when you think you know it.",
      input: INPUT,
      async handler(args, ctx) {
        const v = validateInput(INPUT, args);
        if (!v.ok) return { ok: false, cause: "bad_request", error: v.errors.join("; ") };
        const country = String(v.value.country).toUpperCase(), year = Number(v.value.year);
        const r = await ctx.get("nagerdate", `/api/v3/PublicHolidays/${year}/${country}`);
        if (!r.ok || !Array.isArray(r.data)) return r;
        const rows = (r.data as Row[]).map((x) => Object.fromEntries(FIELDS.map((f) => [f, x[f]])));
        if (country !== "KR") return { ...r, data: rows };
        const data = koreanDays(rows, year).map((x) => ({ ...x, weekday: WEEKDAY[new Date(`${String(x.date)}T00:00:00Z`).getUTCDay()] }));
        return { ...r, data, note: koreanFeasts(data, year) + ". Checked with the Korean lunar calendar: use these dates, not remembered ones. The source leaves out Korean holidays that fall on a weekend; Sonbal put them back and named the substitute days. One-off holidays set later (an election, a temporary day off) may be missing" };
      },
    },
  },
};
