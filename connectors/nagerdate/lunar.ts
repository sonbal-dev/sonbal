// nagerdate_lunar: solar days in the Korean lunar calendar (음력) and back, leap months (윤달) included, worked out here
// from the calendar that comes with the runtime: nothing is sent. Also 손 없는 날, the lunar days on which people like to move house.
import { bad, tool } from "../../src/connectors/helpers.js";
import type { InputField } from "../../src/connectors/schema.js";
import type { Envelope } from "../../src/core/types.js";

const INPUT: Record<string, InputField> = {
  solar: { type: "string", description: "A solar day (2027-01-16) or month (2027-01, every day of it) to give in lunar" },
  lunar: { type: "string", description: "A lunar day to give in solar: with its year (2027-01-15), or without (08-15: this year and the four after it, for a birthday or 제사)" },
  leap: { type: "boolean", description: "true: the lunar month is a leap month (윤달)" },
  moving_days: { type: "boolean", description: "true, with solar a month: only the days without 손 (손 없는 날)" },
};
const DAY = 864e5, FIRST = 1912, LAST = 2050;
const DANGI = new Intl.DateTimeFormat("en-u-ca-dangi", { year: "numeric", month: "numeric", day: "numeric", timeZone: "UTC" });
const WEEKDAY = ["일", "월", "화", "수", "목", "금", "토"];
const two = (n: number): string => String(n).padStart(2, "0");

interface LunarDay { year: number; month: number; day: number; leap: boolean }
export function lunarOf(t: number): LunarDay {
  const p = Object.fromEntries(DANGI.formatToParts(t).map((x) => [x.type as string, x.value])), month = String(p.month);
  return { year: Number(p.relatedYear), month: parseInt(month, 10), day: Number(p.day), leap: month.endsWith("bis") };
}
/** The solar days of a lunar day in the lunar year: none when that month has no such day, or was no leap month. */
export function solarOf(l: LunarDay): number[] {
  const out: number[] = [];
  for (let t = Date.UTC(l.year, 0, 15); t < Date.UTC(l.year + 1, 2, 1); t += DAY) {
    const x = lunarOf(t);
    if (x.year === l.year && x.month === l.month && x.day === l.day && x.leap === l.leap) out.push(t);
  }
  return out;
}
const row = (t: number): Record<string, unknown> => {
  const l = lunarOf(t), solar = new Date(t);
  return { solar: solar.toISOString().slice(0, 10), weekday: WEEKDAY[solar.getUTCDay()], lunar: `${l.year}-${two(l.month)}-${two(l.day)}`, leap_month: l.leap, moving_day: l.day % 10 === 9 || l.day % 10 === 0 };
};
const refused = (why: string): Envelope => ({ ...bad(why), next_steps: ['Call it with solar: "2027-01" (a month), solar: "2027-01-16", lunar: "2027-01-15" or lunar: "08-15" (every year).'] });

function answer(a: Record<string, unknown>): Envelope {
  const solar = String(a.solar ?? "").trim(), lunar = String(a.lunar ?? "").trim();
  if ((solar === "") === (lunar === "")) return refused("give solar or lunar, one of them");
  const m = /^(?:(\d{4})[-./]?)?(\d{1,2})(?:[-./]?(\d{1,2}))?$/.exec(solar !== "" ? solar : lunar);
  const inRange = (y: number): boolean => y >= FIRST && y <= LAST;
  let rows: Record<string, unknown>[];
  if (solar !== "") {
    if (m === null || m[1] === undefined || !inRange(Number(m[1]))) return refused(`solar "${solar}" is no day or month from ${FIRST} to ${LAST}`);
    const from = Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3] ?? 1)), to = m[3] !== undefined ? from : Date.UTC(Number(m[1]), Number(m[2]), 0);
    if (new Date(from).getUTCMonth() !== Number(m[2]) - 1) return refused(`there is no ${solar}`);
    rows = Array.from({ length: (to - from) / DAY + 1 }, (_, i) => row(from + i * DAY));
    if (a.moving_days === true) rows = rows.filter((r) => r.moving_day === true);
  } else {
    // "08-15" reads as year-less month and day; "0815" too.
    const parts = m === null || (m[1] === undefined && m[3] === undefined) ? undefined : { year: m[1] === undefined ? undefined : Number(m[1]), month: Number(m[2]), day: Number(m[3] ?? 0) };
    if (parts === undefined || parts.month < 1 || parts.month > 12 || parts.day < 1 || parts.day > 30 || (parts.year !== undefined && !inRange(parts.year))) return refused(`lunar "${lunar}" is no lunar day from ${FIRST} to ${LAST}`);
    const now = new Date(Date.now() + 9 * 36e5).getUTCFullYear(), years = parts.year !== undefined ? [parts.year] : [0, 1, 2, 3, 4].map((n) => now + n);
    rows = years.flatMap((year) => solarOf({ year, month: parts.month, day: parts.day, leap: a.leap === true }).map(row));
  }
  return {
    ok: true, source: "Korean lunar calendar (dangi) of the runtime, worked out on this computer; nothing was sent", data: rows,
    note: "lunar is in the Korean calendar (Seollal 2027 is 7 February, a day later than in China). moving_day: 손 없는 날, lunar days ending in 9 or 0; a custom, not an official day.",
    ...(rows.length === 0 ? { hints: [a.leap === true ? "That month was no leap month (윤달) in that year: leave leap out." : "That lunar month has only 29 days that year: people keep the 29th instead."] } : {}),
  };
}

export const lunarTool = tool(INPUT, "Korean lunar calendar (음력 양력 변환): a solar day or a whole month in lunar, a lunar day (birthday, 제사, 음력 생일) in solar for one year or the next five, leap months (윤달), and 손 없는 날 of a month for moving house. Worked out here, no key.", async (a) => answer(a));
