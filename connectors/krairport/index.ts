// krairport_flights: a day's flight board of a Korean airport, from the address the site's own page asks. The board has a
// row per flight number, so a shared flight stands in it several times: here it is one row with its other numbers.
import type { ConnectorContext, ConnectorModule } from "../../src/connectors/api.js";
import { validateInput } from "../../src/connectors/input.js";
import type { InputField } from "../../src/connectors/schema.js";
import type { Envelope } from "../../src/core/types.js";
import { isRecord } from "../../src/core/util.js";

const AIRPORTS: Readonly<Record<string, readonly string[]>> = {
  GMP: ["김포", "서울/김포", "서울", "gimpo", "seoul"], PUS: ["김해", "부산", "부산/김해", "gimhae", "busan"], CJU: ["제주", "jeju"], CJJ: ["청주", "cheongju"],
  TAE: ["대구", "daegu"], MWX: ["무안", "muan"], YNY: ["양양", "yangyang"], KWJ: ["광주", "gwangju"], USN: ["울산", "ulsan"], RSU: ["여수", "yeosu"],
  KPO: ["포항경주", "포항", "경주", "pohang"], HIN: ["사천", "진주", "진주/사천", "sacheon"], KUV: ["군산", "gunsan"], WJU: ["원주", "횡성", "wonju"],
};
const plain = (s: string): string => s.trim().toLowerCase().replace(/\s+/g, "").replace(/(?:국제)?공항$|(?:international)?airport$/, "");
export const airportOf = (s: string): string | undefined => Object.keys(AIRPORTS).find((code) => code.toLowerCase() === plain(s) || AIRPORTS[code]!.includes(plain(s)));

const STATUS: Record<string, string> = { cancelled: "결항", delayed: "지연", diverted: "회항" };
const INPUT: Record<string, InputField> = {
  airport: { type: "string", required: true, description: "김포, 김해, 제주, 청주, 대구, 무안, 양양, 광주, 울산, 여수, 포항경주, 사천, 군산, 원주, or the code (GMP, PUS, CJU, ...); not 인천" },
  direction: { type: "string", default: "departures", enum: ["departures", "arrivals"], words: { 출발: "departures", 도착: "arrivals" }, description: "departures 출발 or arrivals 도착" },
  date: { type: "string", description: "YYYY-MM-DD in Korea; today when left out. A coming day has the timetable only: 결항 and 지연 appear on the day itself" },
  city: { type: "string", description: "Only flights to (departures) or from (arrivals) this place: 김포, 김해, 오사카, KIX" },
  flight: { type: "string", description: "One flight number: KE1104" },
  status: { type: "string", enum: Object.keys(STATUS), words: { 결항: "cancelled", 지연: "delayed", 회항: "diverted" }, description: "Only flights with this status" },
  limit: { type: "integer", default: 30, description: "How many flights, by time; the counts are always of all" },
};

type Row = Record<string, unknown>;
const text = (v: unknown): string => (typeof v === "string" ? v.trim() : "");
const clock = (v: unknown): string | null => (/^\d{4}$/.test(text(v)) ? `${text(v).slice(0, 2)}:${text(v).slice(2)}` : null);
const refused = (error: string): Envelope => ({ ok: false, cause: "bad_request", error: `${error}; nothing was sent.` });

/** One row per aircraft: a number sold for another airline's flight joins that flight. */
export function flightsOf(rows: Row[]): Array<Row & { also: string[] }> {
  const own = new Map<string, Row & { also: string[] }>(), shared: Row[] = [];
  const key = (r: Row, number: string): string => `${number} ${text(r.STD)}`;
  for (const r of rows) {
    const master = text(r.CDSR_MST_FL_NM);
    if (master !== "" && master !== text(r.AIR_FLN)) shared.push(r);
    else own.set(key(r, text(r.AIR_FLN)), { ...r, also: [] });
  }
  for (const r of shared) {
    const f = own.get(key(r, text(r.CDSR_MST_FL_NM)));
    if (f) f.also.push(text(r.AIR_FLN));
    else own.set(key(r, text(r.AIR_FLN)), { ...r, also: [] });
  }
  return [...own.values()].sort((a, b) => text(a.STD).localeCompare(text(b.STD)));
}

async function flights(args: Record<string, unknown>, ctx: ConnectorContext): Promise<Envelope> {
  const v = validateInput(INPUT, args);
  if (!v.ok) return { ok: false, cause: "bad_request", error: v.errors.join("; ") };
  const a = v.value as { airport: string; direction: string; date?: string; city?: string; flight?: string; status?: string; limit: number };
  if (a.limit < 1) return refused(`limit is 1 or more (got ${a.limit})`);
  const airport = airportOf(a.airport);
  if (airport === undefined) {
    return refused(/^(?:icn|인천|서울\/인천|incheon)$/.test(plain(a.airport)) ? "Incheon (인천, ICN) is not on this board: use tineo_flight_status_lookup for one flight there, or read the flight page of https://www.airport.kr"
      : `no airport "${a.airport}": give one of ${Object.values(AIRPORTS).map((n) => n[0]).join(", ")}`);
  }
  const today = new Date(ctx.now() + 9 * 3_600_000).toISOString().slice(0, 10), date = a.date ?? today;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return refused(`date is YYYY-MM-DD (got "${date}")`);
  const form = { pInoutGbn: a.direction === "arrivals" ? "I" : "O", pAirport: airport, pGbn: "", pActDate: date, pSthourMin: "00:00", pEnhourMin: "23:59", pCity: "", pAirline: "", pAirlinenum: "", p0: "" };
  const env = await ctx.get("krairport", "/jeju/ajaxf/frPryInfoSvc/getPryInfoList.do", { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams(form).toString() });
  if (!env.ok) return env;
  let body: unknown = env.data;
  if (typeof body === "string") try { body = JSON.parse(body); } catch { body = undefined; }
  const list = isRecord(body) && isRecord(body.data) && Array.isArray(body.data.list) ? body.data.list.filter(isRecord) : undefined;
  if (list === undefined) return { ...env, ok: false, data: undefined, cause: "upstream_error", error: "airport.co.kr did not answer with its flight board (the site may have changed)." };
  const number = a.flight?.toUpperCase().replace(/[\s-]/g, ""), city = a.city === undefined ? undefined : plain(a.city), code = a.city === undefined ? undefined : airportOf(a.city);
  const goes = (f: Row): boolean => city === undefined || text(f.CITY) === (code ?? city.toUpperCase()) || [f.VIA_KOR, f.VIA_ENG].some((n) => text(n).toLowerCase().replace(/\s+/g, "").includes(city));
  const asked = flightsOf(list).filter((f) => goes(f) && (number === undefined || text(f.AIR_FLN) === number || f.also.includes(number)));
  const statuses: Record<string, number> = {};
  for (const f of asked) { const s = text(f.RMK_KOR) || "예정"; statuses[s] = (statuses[s] ?? 0) + 1; }
  const fit = a.status === undefined ? asked : asked.filter((f) => text(f.RMK_KOR) === STATUS[a.status!]);
  const { data: _data, ...rest } = env;
  return {
    ...rest,
    note: [
      date > today ? "a coming day: this is the timetable; 결항 and 지연 are not known until the day itself" : "",
      asked.length === 0 ? `no such flight on that board${list.length > 0 ? ` (it has ${list.length} flight numbers that day)` : " (the airport has none that day, or the day is out of the site's range)"}` : "",
      fit.length > a.limit ? `the first ${a.limit} of ${fit.length} by time; limit gives more` : "",
    ].filter(Boolean).join("; ") || undefined,
    data: {
      airport, date, direction: a.direction, flights: asked.length, by_status: statuses,
      list: fit.slice(0, a.limit).map((f) => ({
        time: clock(f.STD), expected: clock(f.ETD), flight: text(f.AIR_FLN), ...(f.also.length > 0 ? { also: f.also } : {}), airline: text(f.AIR_KOR),
        [a.direction === "arrivals" ? "from" : "to"]: text(f.VIA_KOR), status: text(f.RMK_KOR) || "예정", gate: text(f.GATE) || null, international: f.LINE === "I",
      })),
    },
  };
}

export const krairport: ConnectorModule = {
  tools: {
    flights: {
      description: "The flights of a day at a Korean airport (제주, 김포, 김해 and 11 more; not 인천) with cancellations and delays (결항, 지연, 회항): how many flights in each status, and each flight's time, expected time, number, airline, city, gate. One flight number, one city or only the cancelled ones on request. By the airports' own board, no key.",
      input: INPUT,
      effect: "read",
      handler: flights,
    },
  },
};
