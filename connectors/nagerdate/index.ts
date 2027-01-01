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
const FIXED: Record<string, string> = { "3·1절": "03-01", 노동절: "05-01", 어린이날: "05-05", 제헌절: "07-17", 광복절: "08-15", 개천절: "10-03", 한글날: "10-09", 크리스마스: "12-25" };

/** The day of the Korean lunar calendar in this solar year, in milliseconds. */
function lunar(year: number, day: string): number | undefined {
  for (let t = Date.UTC(year, 0, 1); t < Date.UTC(year + 1, 0, 1); t += DAY) if (LUNAR.format(t) === day) return t;
  return undefined;
}

type Row = Record<string, unknown>;
/** A day marked and not taken off: 제헌절 up to 2025, 한글날 up to 2012. The source says it in `types`. */
const observedOnly = (r: Row): boolean => Array.isArray(r.types) && r.types.length > 0 && !r.types.includes("Public");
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

/** Japanese holidays of a fixed date (the law of 2022 on), by the source's name. */
const FIXED_JP: Record<string, string> = { 元日: "01-01", 建国記念の日: "02-11", 天皇誕生日: "02-23", 昭和の日: "04-29", 憲法記念日: "05-03", みどりの日: "05-04", こどもの日: "05-05", 山の日: "08-11", 文化の日: "11-03", 勤労感謝の日: "11-23" };
/**
 * Japan: the source leaves the days off in lieu out (22 March 2027), or gives the holiday itself that date (6 May 2026 for
 * 憲法記念日). The holidays get their own dates, and the days off the law on national holidays makes (article 3) are added: the
 * next day that is no holiday after one on a Sunday, and a day between two holidays.
 */
export function japaneseDays(rows: readonly Row[], year: number): Row[] {
  if (year < 2022) return [...rows];   // other dates in the law, and holidays moved for the Olympics
  const out: Row[] = rows.map((r) => { const d = FIXED_JP[String(r.localName)]; return d === undefined ? r : { ...r, date: `${year}-${d}` }; });
  const own = new Set(out.map((r) => String(r.date))), off = new Map<string, string>();
  for (const d of own) {
    let t = Date.parse(`${d}T00:00:00Z`);
    if (new Date(t).getUTCDay() === 0) { while (own.has(iso(t))) t += DAY; off.set(iso(t), "in lieu"); }
  }
  for (const d of own) { const t = Date.parse(`${d}T00:00:00Z`) + DAY; if (!own.has(iso(t)) && own.has(iso(t + DAY))) off.set(iso(t), "between two holidays"); }
  const like = out[0];
  for (const [date, why] of off) if (like !== undefined) out.push({ ...like, date, localName: "休日", name: `Day off (${why})` });
  return out.sort((a, b) => String(a.date).localeCompare(String(b.date)));
}

/** Rests of three days or more in a year, also those one day of leave joins, counted from its days off and its weekends. */
export function longRests(daysOff: readonly string[], year: number): Row[] {
  const off = new Set(daysOff), runs: { from: number; to: number; holiday: boolean }[] = [];
  for (let t = Date.UTC(year, 0, 1); t < Date.UTC(year + 1, 0, 1); t += DAY) {
    const holiday = off.has(iso(t));
    if (!holiday && new Date(t).getUTCDay() % 6 !== 0) continue;
    const last = runs[runs.length - 1];
    if (last !== undefined && last.to === t - DAY) { last.to = t; last.holiday ||= holiday; } else runs.push({ from: t, to: t, holiday });
  }
  const out: Row[] = [], add = (from: number, to: number, bridge?: number): void => {
    const dayCount = (to - from) / DAY + 1;
    if (dayCount >= 3) out.push({ startDate: iso(from), endDate: iso(to), dayCount, needBridgeDay: bridge !== undefined, bridgeDays: bridge === undefined ? [] : [iso(bridge)] });
  };
  runs.forEach((r, i) => {
    if (r.holiday) add(r.from, r.to);
    const next = runs[i + 1];
    if (next !== undefined && next.from - r.to === 2 * DAY && (r.holiday || next.holiday)) add(r.from, next.to, r.to + DAY);
  });
  return out;
}

/** Countries the source does not have, and the name of their calendar at Google. */
const CALENDARS: Record<string, string> = { TH: "th", TW: "taiwan", MY: "malaysia", IN: "indian", PH: "philippines", SA: "saudiarabian", IL: "jewish", LK: "lk" };
/** The days of one year in an iCalendar text. */
export function calendarDays(ics: string, year: number): Row[] {
  const text = ics.replace(/\r?\n[ \t]/g, ""), out: Row[] = [];
  for (const e of text.split("BEGIN:VEVENT").slice(1)) {
    const of = (k: string): string => (new RegExp(`^${k}[^:\\r\\n]*:(.*)$`, "m").exec(e)?.[1] ?? "").trim().replace(/\\n.*$/, "").replace(/\\([,;\\])/g, "$1");
    const d = /^(\d{4})(\d\d)(\d\d)/.exec(of("DTSTART"));
    if (d === null || Number(d[1]) !== year) continue;
    out.push({ date: `${d[1]}-${d[2]}-${d[3]}`, name: of("SUMMARY"), day_off: /^(public holiday|공휴일)/i.test(of("DESCRIPTION")) });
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
    long_weekends: {
      description: "Long weekends of a country in a year: start and end date, day count, and whether a bridge day off is needed.",
      input: INPUT,
      async handler(args, ctx) {
        const v = validateInput(INPUT, args);
        if (!v.ok) return { ok: false, cause: "bad_request", error: v.errors.join("; ") };
        const country = String(v.value.country).toUpperCase(), year = Number(v.value.year);
        if (country !== "KR" && country !== "JP") {
          const r = await ctx.get("nagerdate", `/api/v3/LongWeekend/${year}/${country}`);
          return r.ok && !Array.isArray(r.data) ? { ok: false, cause: "not_found", error: `this source has no long weekends of ${country} in ${year}`, next_steps: [`Call nagerdate_holidays({ country: "${country}", year: ${year} }) and count them from its days off.`] } : r;
        }
        const r = await ctx.get("nagerdate", `/api/v3/PublicHolidays/${year}/${country}`);
        if (!r.ok || !Array.isArray(r.data)) return r;
        const days = country === "KR" ? koreanDays(r.data as Row[], year).filter((x) => !observedOnly(x)) : japaneseDays(r.data as Row[], year);
        return { ...r, data: longRests(days.map((x) => String(x.date)), year), note: "Counted from the public holidays, the substitute days and the weekends, for who works Monday to Friday. A row with a bridge day needs that one day of leave." };
      },
    },
    holidays: {
      description: "Public holidays of a country in a year (date, local name, English name, whether nationwide, regions for regional ones). Korea: every day of 설날 and 추석 and each substitute day (대체공휴일) is its own row. Thailand, Taiwan, Malaysia, India and the Philippines too. Use it for any question about a holiday's date, also when you think you know it.",
      input: INPUT,
      async handler(args, ctx) {
        const v = validateInput(INPUT, args);
        if (!v.ok) return { ok: false, cause: "bad_request", error: v.errors.join("; ") };
        const country = String(v.value.country).toUpperCase(), year = Number(v.value.year);
        const r = await ctx.get("nagerdate", `/api/v3/PublicHolidays/${year}/${country}`);
        if (r.ok && !Array.isArray(r.data)) {
          const calendar = CALENDARS[country];
          if (calendar === undefined) return { ok: false, cause: "not_found", error: `this source has no holidays of ${country} in ${year}`, next_steps: [`read_url a page of that country's government that lists its public holidays of ${year}, and say that it is the source.`] };
          const c = await ctx.get("nagerdate", `/calendar/ical/en.${calendar}%23holiday%40group.v.calendar.google.com/public/basic.ics`);
          if (!c.ok || typeof c.data !== "string") return c;
          const data = calendarDays(c.data, year);
          return data.length === 0 ? { ok: false, cause: "not_found", error: `Google's holiday calendar of ${country} has no days of ${year} yet`, next_steps: [`read_url a page of that country's government that lists its public holidays of ${year}.`] }
            : { ...c, data, note: "From Google Calendar's public holiday calendar: the first source has not this country. day_off true: a public holiday; false: a day people observe, no day off. Days marked tentative follow the moon and may move by one." };
        }
        if (!r.ok || !Array.isArray(r.data)) return r;
        const rows = (r.data as Row[]).map((x) => Object.fromEntries(FIELDS.map((f) => [f, x[f]])));
        if (country === "JP") return { ...r, data: japaneseDays(rows, year), note: "The source leaves out Japan's days off in lieu (休日); Sonbal added them by article 3 of its law on national holidays." };
        if (country !== "KR") return { ...r, data: rows, note: "A holiday on a weekend may stand on the weekday it is observed instead, and a substitute day off may be missing: the source is not the same for every country. Check a weekend holiday with the government's list before a plan depends on it." };
        const data = koreanDays(rows, year).map((x) => ({ ...x, weekday: WEEKDAY[new Date(`${String(x.date)}T00:00:00Z`).getUTCDay()], ...(observedOnly(x) ? { day_off: false } : {}) }));
        return { ...r, data, note: koreanFeasts(data, year) + (data.some((x) => x.day_off === false) ? ". Days with day_off false were observed that year and not taken off" : "") + ". Checked with the Korean lunar calendar: use these dates, not remembered ones. The source leaves out Korean holidays that fall on a weekend; Sonbal put them back and named the substitute days. One-off holidays set later (an election, a temporary day off) may be missing" };
      },
    },
  },
};
