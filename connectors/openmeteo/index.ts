// openmeteo_place: the place search, asked in a way that finds Korean cities. The service keeps them under their full
// names only (부산광역시, 강릉시): 부산 finds a hill and two hamlets, 서울 nothing, 강릉 a village in the North. So a short
// Korean name is looked up with its endings as well, and places with people in them come first, the largest on top.
import { inKorea, kmBetween, koreanPlace } from "../../src/connectors/place-name.js";
import type { ConnectorContext, ConnectorModule } from "../../src/connectors/api.js";
import type { Envelope } from "../../src/core/types.js";
import { validateInput } from "../../src/connectors/input.js";
import type { InputField } from "../../src/connectors/schema.js";

const INPUT: Record<string, InputField> = {
  name: { type: "string", required: true, description: "Place name in English, Korean or local spelling, e.g. 부산, Kyoto, Da Nang" },
  count: { type: "integer", default: 5 },
  language: { type: "string", default: "ko", description: "Language of the returned names" },
};
const FIELDS = ["name", "country", "country_code", "admin1", "latitude", "longitude", "timezone", "population", "feature_code", "english", "from"];

/** Cities whose full name does not end in a plain 시. 세종 is known by its English name only. */
const FULL: Record<string, string> = {
  서울: "서울특별시", 부산: "부산광역시", 대구: "대구광역시", 인천: "인천광역시", 광주: "광주광역시", 대전: "대전광역시", 울산: "울산광역시", 세종: "Sejong", 세종시: "Sejong",
};
const SHORT_KOREAN = /^[가-힣]{2,4}$/, HAS_ENDING = /(?:시|군|구|도|읍|면|동|리|역|공항)$/;

/** The names to ask for: the one given, and for a short Korean one the full names a city or county of it may have. */
export function namesToAsk(name: string): string[] {
  const full = FULL[name];
  if (!SHORT_KOREAN.test(name) || (HAS_ENDING.test(name) && full === undefined)) return [name];
  return [...new Set([name, ...(full !== undefined ? [full] : []), ...(full === undefined || name === "광주" ? [`${name}시`] : []), ...(full === undefined ? [`${name}군`] : [])])];
}

type Place = Record<string, unknown>;
const people = (p: Place): number => (typeof p.population === "number" ? p.population : 0);

/** The places of a name, the most people first where several names were asked for; or the failed answer. */
async function lookUp(ctx: ConnectorContext, name: string, count: number, language: string): Promise<{ first: Envelope; places: Place[]; unsure?: string } | { failed: Envelope }> {
  const names = namesToAsk(name);
  const [known, ...answers] = await Promise.all([koreanPlace(ctx, name), ...names.map((n) => ctx.get("openmeteo", "/v1/search", { params: { name: n, count: String(count), language, format: "json" } }))]);
  const first = answers.find((a) => a.ok);
  if (first === undefined) return { failed: answers[0]! };
  const found = answers.flatMap((a) => (a.ok ? ((a.data as { results?: Place[] } | undefined)?.results ?? []) : []));
  const places = [...new Map(found.map((p) => [`${p.latitude},${p.longitude}`, p])).values()];
  // With one name asked the service's own order stands; with several the lists are joined by size.
  if (names.length > 1) places.sort((a, b) => people(b) - people(a));
  if (known === undefined) return { first, places };
  if (known === "unanswered") return { first, places, ...(places.length > 0 ? { unsure: UNSURE } : {}) };
  // The place everyone means by the name comes first: the service's own entry of it when it has one, else the point itself.
  const near = (p: Place): boolean => kmBetween(known, { latitude: Number(p.latitude), longitude: Number(p.longitude) }) < 60, own = places.filter(near);
  const point: Place = { name: known.title, ...(known.english !== undefined ? { english: known.english } : {}), ...(inKorea(known) ? { country: "대한민국", country_code: "KR" } : {}), latitude: known.latitude, longitude: known.longitude, from: "Wikipedia and Wikidata" };
  return { first, places: [...(own.length > 0 && !own.every((p) => people(p) === 0) ? own : [point, ...own]), ...places.filter((p) => !near(p))].slice(0, Math.max(count, 1)) };
}
const UNSURE = "the source that knows Korean names of places did not answer just now, so this may be another place of a like name (강남구 found a hill in 충남): check admin1 and the coordinates, or give latitude and longitude, or ask again in a minute";
const NO_PLACE = "no place has this name: try its English or local spelling (Seoul, Da Nang), or a larger place nearby";
const ONLY_SMALL = "no town of any size has this name, only small places or landmarks: check admin1, or try the English spelling or the city it is in";
const onlySmall = (name: string, places: Place[]): boolean => /[가-힣]/.test(name) && places[0]?.from === undefined && places.every((p) => people(p) === 0);
const shown = (p: Place): Place => Object.fromEntries(FIELDS.filter((f) => p[f] !== undefined).map((f) => [f, p[f]]));

const WHERE: Record<string, InputField> = {
  place: { type: "string", description: "City, town or area by name in Korean, English or its own spelling, e.g. 부산, Da Nang, Kyoto. Give this, or latitude and longitude." },
  latitude: { type: "number", description: "Decimal degrees north, e.g. 37.57 for Seoul. With longitude, instead of place." },
  longitude: { type: "number", description: "Decimal degrees east, e.g. 126.98 for Seoul. With latitude, instead of place." },
};
const FORECAST: Record<string, InputField> = {
  ...WHERE,
  start_date: { type: "string", description: "YYYY-MM-DD, within the next 16 days (with end_date)" },
  end_date: { type: "string", description: "YYYY-MM-DD, within the next 16 days (with start_date)" },
  forecast_days: { type: "integer", default: 7, description: "1-16, today first; not used when dates are given" },
};
const CLIMATE: Record<string, InputField> = {
  ...WHERE,
  start_date: { type: "string", required: true, description: "YYYY-MM-DD, from 1940" },
  end_date: { type: "string", required: true, description: "YYYY-MM-DD, at least 5 days before today" },
};
type At = { latitude: string; longitude: string; place?: Place; note?: string };

/** Where the weather is asked for: the coordinates given, or the largest place of the name given. */
async function whereabouts(v: Record<string, unknown>, ctx: ConnectorContext): Promise<At | { failed: Envelope }> {
  if (v.latitude !== undefined && v.longitude !== undefined) return { latitude: String(v.latitude), longitude: String(v.longitude) };
  const name = typeof v.place === "string" ? v.place.trim() : "";
  if (name === "") return { failed: { ok: false, cause: "bad_request", error: 'give place (a name, e.g. "부산"), or latitude and longitude; nothing was sent' } };
  const r = await lookUp(ctx, name, 5, "ko");
  if ("failed" in r) return r;
  const p = r.places[0];
  if (p === undefined) return { failed: { ok: false, cause: "bad_request", error: `"${name}": ${NO_PLACE}` } };
  return { latitude: String(p.latitude), longitude: String(p.longitude), place: shown(p), ...(r.unsure !== undefined ? { note: r.unsure } : onlySmall(name, r.places) ? { note: ONLY_SMALL } : {}) };
}
const withPlace = (env: Envelope, at: At): Envelope => ({
  ...env, ...(at.place !== undefined ? { place: at.place } : {}), ...(at.note !== undefined ? { note: [env.note, at.note].filter(Boolean).join("; ") } : {}),
});

/** The forecast is a model's: the warnings in force are the Korean weather office's. */
const warningsOf = (p: Place | undefined): string | undefined => (p?.country_code !== "KR" ? undefined
  : 'official weather warnings (기상특보) are not in this forecast; those in force now, by area: read_url({url: "https://www.weather.go.kr/w/wnuri-fct2021/weather/warning.do", table: "해제예고"})');

/** A tool that answers for one place: its arguments checked, the place found, and named in the answer. */
const weather = (input: Record<string, InputField>, ask: (v: Record<string, unknown>, at: At, ctx: ConnectorContext) => Promise<Envelope>, more: (p: Place | undefined) => string | undefined = () => undefined) =>
  async (args: Record<string, unknown>, ctx: ConnectorContext): Promise<Envelope> => {
    const v = validateInput(input, args);
    if (!v.ok) return { ok: false, cause: "bad_request", error: v.errors.join("; ") };
    const at = await whereabouts(v.value, ctx);
    if ("failed" in at) return at.failed;
    const env = await ask(v.value, at, ctx), note = env.ok ? more(at.place) : undefined;
    return withPlace(inWords(note === undefined ? env : { ...env, note: [env.note, note].filter(Boolean).join("; ") }), at);
  };
/** The service's weather codes (WMO 4677, as its docs list them) in words. */
const SKY: Record<number, string> = {
  0: "맑음 (clear)", 1: "대체로 맑음 (mainly clear)", 2: "구름 조금 (partly cloudy)", 3: "흐림 (overcast)", 45: "안개 (fog)", 48: "서리 안개 (rime fog)",
  51: "약한 이슬비 (light drizzle)", 53: "이슬비 (drizzle)", 55: "강한 이슬비 (dense drizzle)", 56: "약한 어는 이슬비 (light freezing drizzle)", 57: "어는 이슬비 (freezing drizzle)",
  61: "약한 비 (light rain)", 63: "비 (rain)", 65: "강한 비 (heavy rain)", 66: "약한 어는 비 (light freezing rain)", 67: "어는 비 (freezing rain)",
  71: "약한 눈 (light snow)", 73: "눈 (snow)", 75: "강한 눈 (heavy snow)", 77: "싸락눈 (snow grains)", 80: "약한 소나기 (light rain showers)", 81: "소나기 (rain showers)", 82: "강한 소나기 (violent rain showers)",
  85: "약한 소낙눈 (light snow showers)", 86: "강한 소낙눈 (heavy snow showers)", 95: "뇌우 (thunderstorm)", 96: "우박을 동반한 뇌우 (thunderstorm with hail)", 99: "강한 우박을 동반한 뇌우 (thunderstorm with heavy hail)",
};
/** A week or more of days in one line each: the averages a season is told by, which the lists side by side leave to be reckoned. */
function period(d: Record<string, unknown>): Record<string, unknown> | undefined {
  const days = d.time;
  if (!Array.isArray(days) || days.length < 7) return undefined;
  const of = (k: string): Array<{ v: number; at: unknown }> => (Array.isArray(d[k]) ? (d[k] as unknown[]) : []).flatMap((v, i) => (typeof v === "number" ? [{ v, at: days[i] }] : []));
  const r1 = (n: number): number => Math.round(n * 10) / 10;
  const mean = (x: Array<{ v: number }>): number | undefined => (x.length > 0 ? r1(x.reduce((a, b) => a + b.v, 0) / x.length) : undefined);
  const highs = of("temperature_2m_max"), lows = of("temperature_2m_min"), rain = of("precipitation_sum");
  if (highs.length === 0 || lows.length === 0) return undefined;
  return {
    days: highs.length, average_high: mean(highs), average_low: mean(lows),
    warmest: highs.reduce((a, b) => (b.v > a.v ? b : a)), coldest: lows.reduce((a, b) => (b.v < a.v ? b : a)),
    ...(rain.length > 0 ? { precipitation_mm: r1(rain.reduce((a, b) => a + b.v, 0)), wet_days: rain.filter((x) => x.v >= 1).length } : {}),
    unit: "°C; wet_days: days with 1 mm or more",
  };
}
/** A day of the week beside each date: a model told Saturday's storm as Friday's. */
const WEEKDAY = ["일 (Sun)", "월 (Mon)", "화 (Tue)", "수 (Wed)", "목 (Thu)", "금 (Fri)", "토 (Sat)"];
const weekday = (d: unknown): string | null => (typeof d === "string" && /^\d{4}-\d{2}-\d{2}$/.test(d) ? WEEKDAY[new Date(`${d}T00:00:00Z`).getUTCDay()] ?? null : null);
/** The answer with each day's weather in words beside its code, and its day of the week. */
function inWords(env: Envelope): Envelope {
  const d = env.data as { daily?: Record<string, unknown>; current?: Record<string, unknown> } | undefined;
  const now = d?.current !== undefined && typeof d.current.weather_code === "number" ? { current: { ...d.current, weather: SKY[d.current.weather_code] ?? null } } : {};
  const codes = d?.daily?.weather_code;
  if (!env.ok || !Array.isArray(codes)) return env;
  const s = period(d!.daily!);
  return { ...env, ...(s !== undefined ? { summary: s } : {}), data: { ...d, ...now, daily: { ...d!.daily, ...(Array.isArray(d!.daily!.time) ? { weekday: d!.daily!.time.map(weekday) } : {}), weather: codes.map((c) => (typeof c === "number" ? SKY[c] ?? null : null)) } } };
}
const DAILY = "temperature_2m_max,temperature_2m_min,precipitation_sum";
const MODELLED = "past weather worked out by a model for an area of several km, not measured at a station: say so. A station's count of wet days can differ, most of all near mountains and coasts";

const GRADES = ["좋음 (good)", "보통 (moderate)", "나쁨 (bad)", "매우 나쁨 (very bad)"];
/** Korea's own grades of the air (에어코리아), by the upper end of each: µg/m³. */
export const grade = (v: unknown, ends: readonly number[]): string | undefined =>
  (typeof v === "number" && Number.isFinite(v) ? GRADES[ends.filter((e) => Math.round(v) > e).length] : undefined);
const PM10 = [30, 80, 150], PM25 = [15, 35, 75];
/** Hours in days: each day's average with its grade, and its highest hour. A day the model does not reach the end of says how many hours it has. */
function airDays(hours: readonly Place[]): Place[] {
  const of = new Map<string, Place[]>();
  for (const x of hours) { const day = String(x.time).slice(0, 10); of.set(day, [...(of.get(day) ?? []), x]); }
  return [...of].flatMap(([date, rows]) => {
    const part = (key: "pm10" | "pm2_5", ends: readonly number[]): Place => {
      const got = rows.filter((x) => typeof x[key] === "number") as (Place & Record<typeof key, number>)[];
      if (got.length === 0) return {};
      const avg = Math.round(got.reduce((a, x) => a + x[key], 0) / got.length * 10) / 10, top = got.reduce((a, x) => (x[key] > a[key] ? x : a));
      return { [`${key}_avg`]: avg, [`${key}_grade`]: grade(avg, ends), [`${key}_max`]: top[key], [`${key}_max_at`]: String(top.time).slice(11, 16) };
    };
    const both = { ...part("pm10", PM10), ...part("pm2_5", PM25) };
    return Object.keys(both).length > 0 ? [{ date, weekday: weekday(date), hours: rows.length, ...both }] : [];
  });
}

/** Codes of the 동 change with the districts, seldom. */
const ZONE_TTL = 30 * 86_400;
interface Zone { code: string; latitude: number; longitude: number }

/** The code of the 동 nearest to a point, by the lists the weather office's own page asks: provinces, their cities, their 동. */
async function dongOf(ctx: ConnectorContext, at: { latitude: number; longitude: number }): Promise<string | undefined> {
  const list = async (params: Record<string, string>): Promise<Zone[]> => {
    const r = await ctx.get("openmeteo", "/w/rest/zone/dong.do", { params, cacheTtl: ZONE_TTL });
    return (r.ok && Array.isArray(r.data) ? r.data as Place[] : []).map((z) => ({ code: String(z.code), latitude: Number(z.lat), longitude: Number(z.lon) }))
      .filter((z) => /^\d{10}$/.test(z.code) && Number.isFinite(z.latitude) && Number.isFinite(z.longitude)).sort((a, b) => kmBetween(at, a) - kmBetween(at, b));
  };
  // A province's own point can lie further than its neighbour's: the cities of the nearest three are looked at.
  const near = (await list({ type: "WIDE" })).slice(0, 3);
  const cities = (await Promise.all(near.map((w) => list({ type: "CITY", wideCode: w.code })))).flat().sort((a, b) => kmBetween(at, a) - kmBetween(at, b)).slice(0, 2);
  const dongs = (await Promise.all(cities.map((c) => list({ type: "DONG", wideCode: `${c.code.slice(0, 2)}00000000`, cityCode: c.code })))).flat();
  return dongs.sort((a, b) => kmBetween(at, a) - kmBetween(at, b))[0]?.code;
}

/** What the station of that 동 measured last (한국환경공단, as the weather office shows it). */
export function stationAir(html: string, now: string): Place | undefined {
  const value = (key: string): number | undefined => {
    const m = new RegExp(`\\(${key}\\)</small>[\\s\\S]{0,300}?class="air-lvv">\\s*([\\d.]+)\\s*<`).exec(html);
    return m === null ? undefined : Number(m[1]);
  };
  const at = />\s*([^<>]*?측정소)\s*(?:\(([^)<]*)\))?\s*(\d{2})\.(\d{2})\.\s*\([^)]*\)\s*(\d{2}):(\d{2})\s*기준/.exec(html);
  const pm10 = value("PM10"), pm25 = value("PM2\\.5");
  if (at === null || (pm10 === undefined && pm25 === undefined)) return undefined;
  // The page leaves the year out: in the first days of January a reading of December is last year's.
  const year = Number(now.slice(0, 4)) - (Number(at[3]) > Number(now.slice(5, 7)) ? 1 : 0);
  return {
    station: at[1], ...(at[2] ? { kind: at[2] } : {}), measured_at: `${year}-${at[3]}-${at[4]}T${at[5]}:${at[6]}`,
    ...(pm10 !== undefined ? { pm10, pm10_grade: grade(pm10, PM10) } : {}), ...(pm25 !== undefined ? { pm2_5: pm25, pm2_5_grade: grade(pm25, PM25) } : {}),
  };
}
async function measuredAir(ctx: ConnectorContext, at: { latitude: number; longitude: number }, now: string): Promise<Place | undefined> {
  const code = await dongOf(ctx, at);
  if (code === undefined) return undefined;
  const r = await ctx.get("openmeteo", "/w/wnuri-fct2021/main/current-weather.do", { params: { code, unit: "m/s" } });
  const got = r.ok && typeof r.data === "string" ? stationAir(r.data, now) : undefined;
  const old = got === undefined ? 0 : Math.floor((Date.parse(`${now.slice(0, 16)}:00Z`) - Date.parse(`${got.measured_at}:00Z`)) / 3_600_000);
  return got !== undefined && old >= 3 ? { ...got, hours_old: old } : got;
}
const KOREAN_AIR = "In Korea the model is often too high: in Seoul in December 2026 its PM2.5 had the measured grade on 21 of 31 days and said 나쁨 on 8 days measured 좋음 or 보통. For now give station, and with hours_old say that it is old (a measurement, with the station's name and measured_at; it is the station the weather office names for that 동, at times one of the next town); for today and tomorrow the official forecast by region: read_url({url: \"https://www.airkorea.or.kr/web/dustForecast?pMENU_NO=113\", table: \"인천\"}) (the first table is today, the second tomorrow)";

export const openmeteo: ConnectorModule = {
  tools: {
    air: {
      description: "Fine dust and air quality at a place, now and for the next 24 hours per hour, and for today and the next three days (days: average, highest and when, for '내일 미세먼지'): PM10 (미세먼지) and PM2.5 (초미세먼지) in µg/m³ with the grade Korea uses (좋음, 보통, 나쁨, 매우 나쁨) already worked out. In Korea also what the nearest station measured last (station). The rest is from a weather model, not measured.",
      input: WHERE,
      names: { name: "place" },
      handler: weather(WHERE, async (_v, at, ctx) => {
        const here = { latitude: Number(at.latitude), longitude: Number(at.longitude) }, korean = inKorea(here);
        const r = await ctx.get("openmeteo", "/v1/air-quality", { params: { latitude: at.latitude, longitude: at.longitude, current: "pm10,pm2_5", hourly: "pm10,pm2_5", forecast_days: "4", timezone: "auto" } });
        const d = r.data as { current?: Record<string, unknown>; hourly?: Record<string, unknown[]>; timezone?: string } | undefined;
        if (!r.ok || d?.current === undefined) return r;
        const row = (time: unknown, pm10: unknown, pm25: unknown): Place => ({ time, pm10, pm10_grade: grade(pm10, PM10), pm2_5: pm25, pm2_5_grade: grade(pm25, PM25) });
        const h = d.hourly ?? {}, hour = String(d.current.time).slice(0, 13);
        const station = korean ? await measuredAir(ctx, here, String(d.current.time)) : undefined;
        const all = (h.time ?? []).map((t, i) => row(t, h.pm10?.[i], h.pm2_5?.[i])).filter((x) => String(x.time).slice(0, 13) >= hour);
        return {
          ...r, data: { ...(station !== undefined ? { station } : {}), [korean ? "model_now" : "now"]: row(d.current.time, d.current.pm10, d.current.pm2_5), days: airDays(all), next_24_hours: all.slice(0, 24) },
          unit: "µg/m³", timezone: d.timezone,
          note: "use the grades as given. They are Korea's (PM10 0-30, 31-80, 81-150, over; PM2.5 0-15, 16-35, 36-75, over). A model's value for the area: a station can differ"
            + (korean ? `. ${KOREAN_AIR}${station === undefined ? ". The station's value did not come just now" : ""}` : ""),
        };
      }),
    },
    forecast: {
      description: "The weather now (current: temperature, 체감온도 apparent_temperature, humidity, rain, wind) and the daily forecast for a place given by its name, up to 16 days (rows per day: max/min temperature °C, precipitation mm and its chance %, the weather in words, max wind km/h, sunrise, sunset, UV index), in the place's local time.",
      input: FORECAST,
      names: { name: "place" },
      handler: weather(FORECAST, (v, at, ctx) => {
        const dates = v.start_date !== undefined || v.end_date !== undefined;
        return ctx.get("openmeteo", "/v1/forecast", { params: {
          latitude: at.latitude, longitude: at.longitude, daily: `${DAILY},precipitation_probability_max,weather_code,wind_speed_10m_max,sunrise,sunset,uv_index_max`, timezone: "auto",
          ...(dates ? { start_date: String(v.start_date ?? v.end_date), end_date: String(v.end_date ?? v.start_date) } : { forecast_days: String(v.forecast_days), current: "temperature_2m,apparent_temperature,relative_humidity_2m,precipitation,weather_code,wind_speed_10m" }),
        } });
      }, warningsOf),
    },
    climate: {
      description: "Past daily weather for a place given by its name and a date range (from 1940): use the same dates in earlier years to see what a trip's season is usually like. summary has the average high and low, the warmest and coldest day, the precipitation and the wet days of the period: ask one year's month at a time. From a weather model, not a station.",
      input: CLIMATE,
      names: { name: "place" },
      handler: weather(CLIMATE, async (v, at, ctx) => {
        const r = await ctx.get("openmeteo", "/v1/archive", { params: {
        latitude: at.latitude, longitude: at.longitude, start_date: String(v.start_date), end_date: String(v.end_date), daily: `${DAILY},weather_code,wind_speed_10m_max`, timezone: "auto",
        } });
        return r.ok ? { ...r, note: MODELLED } : r;
      }),
    },
    place: {
      description: "Find a place's coordinates, country and time zone by name (city, town, airport; Korean, English or local spelling), the largest first. Check country and admin1. The weather tools take a name themselves; use this for the coordinates, or to choose between places of one name.",
      input: INPUT,
      async handler(args, ctx) {
        const v = validateInput(INPUT, args);
        if (!v.ok) return { ok: false, cause: "bad_request", error: v.errors.join("; ") };
        const name = String(v.value.name).trim(), count = Math.max(1, Math.min(Number(v.value.count), 100));
        const r = await lookUp(ctx, name, count, String(v.value.language));
        if ("failed" in r) return r.failed;
        const data = r.places.slice(0, count).map(shown);
        const note = data.length === 0 ? NO_PLACE : r.unsure !== undefined ? r.unsure : onlySmall(name, r.places) ? ONLY_SMALL : undefined;
        return { ...r.first, data, ...(note !== undefined ? { note } : {}) };
      },
    },
  },
};
