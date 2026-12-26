// seoulair_days: Seoul's measured air by day. The city's open API gives one day per request, so a year was asked 365
// times; the city's statistics page gets a month at once from this address, the average of the city and every district.
import type { ConnectorContext, ConnectorModule } from "../../src/connectors/api.js";
import { validateInput } from "../../src/connectors/input.js";
import type { InputField } from "../../src/connectors/schema.js";
import type { Envelope } from "../../src/core/types.js";
import { isRecord } from "../../src/core/util.js";

const CITY = "서울시 평균", GRADES = ["좋음", "보통", "나쁨", "매우 나쁨"] as const;
type Grade = (typeof GRADES)[number];
const MAX_MONTHS = 36;
/** Upper ends of 좋음, 보통 and 나쁨 of a day's average, as the ministry of environment grades it. */
const ENDS: Record<string, readonly [number, number, number]> = { pm10: [30, 80, 150], pm25: [15, 35, 75] };
const UNITS: Record<string, string> = { pm10: "µg/m³", pm25: "µg/m³", o3: "ppm", no2: "ppm", co: "ppm", so2: "ppm" };

const INPUT: Record<string, InputField> = {
  from: { type: "string", required: true, pattern: "^\\d{4}-(?:0[1-9]|1[0-2])(?:-\\d{2})?$", description: "First month, YYYY-MM (or a day, YYYY-MM-DD)" },
  to: { type: "string", pattern: "^\\d{4}-(?:0[1-9]|1[0-2])(?:-\\d{2})?$", description: `Last month or day; default: today. At most ${MAX_MONTHS} months in one call` },
  item: { type: "string", default: "pm10", enum: Object.keys(UNITS), description: "pm10 미세먼지, pm25 초미세먼지, o3 오존, no2 이산화질소, co 일산화탄소, so2 아황산가스" },
  place: { type: "string", default: CITY, description: `${CITY}, or a district such as 강남구` },
  only: { type: "string", enum: [...GRADES], description: "Give only the days of this grade or worse (pm10 and pm25), e.g. 나쁨; the counts are still of every day" },
};

export const gradeOf = (item: string, value: number): Grade | undefined => {
  const ends = ENDS[item];
  return ends === undefined ? undefined : GRADES[value <= ends[0] ? 0 : value <= ends[1] ? 1 : value <= ends[2] ? 2 : 3];
};
const months = (from: string, to: string): string[] => {
  const out: string[] = [];
  for (let y = Number(from.slice(0, 4)), m = Number(from.slice(5, 7)); `${y}-${String(m).padStart(2, "0")}` <= to.slice(0, 7); m === 12 ? (y++, m = 1) : m++) out.push(`${y}-${String(m).padStart(2, "0")}`);
  return out;
};
const refused = (error: string): Envelope => ({ ok: false, cause: "bad_request", error });

async function days(args: Record<string, unknown>, ctx: ConnectorContext): Promise<Envelope> {
  const v = validateInput(INPUT, args);
  if (!v.ok) return refused(v.errors.join("; "));
  const a = v.value as { from: string; to?: string; item: string; place: string; only?: Grade };
  const today = new Date(ctx.now() + 9 * 3600_000).toISOString().slice(0, 10);
  const to = a.to === undefined || a.to > today ? today : a.to;
  if (a.from > to) return refused(`from (${a.from}) is after ${a.to === undefined || a.to > today ? "today" : "to"} (${to}); nothing was sent.`);
  if (a.only !== undefined && ENDS[a.item] === undefined) return refused(`${a.item} has no 좋음/나쁨 grade by day; leave only out.`);
  const asked = months(a.from, to);
  if (asked.length > MAX_MONTHS) return refused(`${asked.length} months asked, at most ${MAX_MONTHS} in one call; nothing was sent.`);
  const rows: Array<{ date: string; value: number; grade?: Grade }> = [], empty: string[] = [], blank: string[] = [];
  let last: Envelope | undefined;
  for (const month of asked) {
    const [y, m] = month.split("-") as [string, string];
    const env = await ctx.get("seoulair", "/statistics/period/day", {
      method: "POST", headers: { "content-type": "application/json" },
      body: { pollutantType: a.item, searchYear: y, searchMonth: m, searchDate: `${y}${m}`, pageNum: 1, localCd: [], allLocalCdYn: "Y" },
    });
    if (!env.ok) return env;
    // The site sends its JSON as text/html.
    let body: unknown = env.data;
    if (typeof body === "string") try { body = JSON.parse(body); } catch { body = undefined; }
    const list = isRecord(body) && Array.isArray(body.list) ? body.list.filter(isRecord) : undefined;
    if (list === undefined) return { ...env, ok: false, cause: "upstream_error", error: "cleanair.seoul.go.kr answered without its list (the site may have changed)." };
    const row = list.find((r) => r.msrstename === a.place);
    if (row === undefined && list.length > 0) return refused(`no place "${a.place}": give one of ${list.map((r) => String(r.msrstename)).join(", ")}.`);
    last = env;
    const before = rows.length, without: string[] = [];
    for (let d = 1; d <= 31; d++) {
      const value = row?.[`day${d}`], date = `${month}-${String(d).padStart(2, "0")}`;
      if (date < a.from || (to.length === 10 && date > to)) continue;
      if (typeof value !== "number") { if (date < today && !Number.isNaN(Date.parse(date)) && new Date(date).getUTCDate() === d) without.push(date); continue; }
      const grade = gradeOf(a.item, value);
      rows.push({ date, value, ...(grade !== undefined ? { grade } : {}) });
    }
    if (rows.length === before) empty.push(month); else blank.push(...without);
  }
  const count = Object.fromEntries(GRADES.map((g) => [g, rows.filter((r) => r.grade === g).length]));
  const worst = rows.reduce<(typeof rows)[number] | undefined>((w, r) => (w === undefined || r.value > w.value ? r : w), undefined);
  const from = a.only === undefined ? 0 : GRADES.indexOf(a.only);
  const shown = a.only === undefined ? rows : rows.filter((r) => GRADES.indexOf(r.grade!) >= from);
  const mean = rows.length === 0 ? null : Number((rows.reduce((n, r) => n + r.value, 0) / rows.length).toPrecision(3));
  return {
    ...last!, unit: UNITS[a.item],
    note: [
      `measured, ${a.place}, day averages; not the ministry's final figures`,
      rows.at(-1)?.date === today ? `${today} is the average of today so far` : "",
      empty.length > 0 ? `no values for ${empty.join(", ")}` : "",
      blank.length > 0 ? `${blank.length} day${blank.length === 1 ? " has" : "s have"} no value: ${blank.length > 10 ? `${blank[0]} to ${blank.at(-1)}` : blank.join(", ")}` : "",
      a.only !== undefined ? `days lists only ${a.only} or worse; the counts are of all ${rows.length} days` : "",
    ].filter(Boolean).join("; "),
    data: { place: a.place, item: a.item, from: rows[0]?.date ?? null, to: rows.at(-1)?.date ?? null, days_counted: rows.length, ...(ENDS[a.item] ? { days_by_grade: count } : {}), average: mean, highest: worst ?? null, days: shown },
  };
}

export const seoulair: ConnectorModule = {
  tools: {
    days: {
      description: "Seoul's measured air by day over months or years (미세먼지 pm10, 초미세먼지 pm25, ozone and others; the city's average or one district): how many days were 좋음, 보통, 나쁨, 매우 나쁨, the average, the worst day, and each day's value. For \"how many bad dust days last year\" give only: \"나쁨\".",
      input: INPUT,
      effect: "read",
      handler: days,
    },
  },
};
