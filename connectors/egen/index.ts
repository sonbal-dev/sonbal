// egen_open_now: which pharmacies or clinics around a place are open at this moment, from the emergency-care portal's own
// map search. The portal says itself whether a place is open now (OPERATIONYN), holidays included, and lists those first.
import { closedByRemark } from "./remark.js";
import type { ConnectorContext, ConnectorModule } from "../../src/connectors/api.js";
import { validateInput } from "../../src/connectors/input.js";
import type { InputField } from "../../src/connectors/schema.js";
import type { Envelope } from "../../src/core/types.js";
import { isRecord } from "../../src/core/util.js";

type Row = Record<string, unknown>;
const PAGE = 10, MOST_PAGES = 5;
/** The portal's codes of the departments people ask for by name. */
const DEPARTMENTS: Record<string, string> = {
  내과: "D001", 소아과: "D002", 소아청소년과: "D002", 신경과: "D003", 정신과: "D004", 정신건강의학과: "D004", 외과: "D006", 정형외과: "D008", 신경외과: "D009", 성형외과: "D010",
  산부인과: "D011", 안과: "D012", 이비인후과: "D013", 비뇨의학과: "D014", 비뇨기과: "D014", 재활의학과: "D016", 가정의학과: "D022", 응급의학과: "D024", 치과: "D026",
};
const DAYS = ["SUNDAY", "MONDAY", "TUESDAY", "WEDNESDAY", "THURSDAY", "FRIDAY", "SATURDAY"] as const;
const INPUT: Record<string, InputField> = {
  place: { type: "string", description: "Where: a station, a dong, a building or an address (화곡역, 강서구 화곡동). Give this, or lat and lon" },
  lat: { type: "number", description: "Latitude, instead of place" },
  lon: { type: "number", description: "Longitude, instead of place" },
  kind: { type: "string", default: "pharmacy", enum: ["pharmacy", "hospital"], description: "pharmacy: 약국; hospital: 병원, 의원, 치과, 한의원" },
  department: { type: "string", description: `With hospital: one of ${[...new Set(Object.keys(DEPARTMENTS))].join(", ")}` },
  km: { type: "integer", default: 3, description: "How far around: 1 or 3" },
  limit: { type: "integer", default: 10, description: "How many to list, 1 to 50" },
};
const text = (v: unknown): string => String(v ?? "").replace(/\s+/g, " ").trim();
const refused = (error: string, next?: string[]): Envelope => ({ ok: false, cause: "bad_request", error: `${error}; nothing was looked up.`, ...(next ? { next_steps: next } : {}) });

/** The point of a place's name, by Kakao's map (the user's key). */
async function pointOf(ctx: ConnectorContext, place: string): Promise<{ lat: number; lon: number; name: string } | Envelope> {
  const env = await ctx.get("kakao", "/v2/local/search/keyword.json", { params: { query: place, size: "1" } });
  if (!env.ok) return { ...env, next_steps: [`The place's name is looked up with the kakao connector, which did not answer. Give lat and lon instead (openmeteo_place finds a district's: openmeteo_place({name: "${place}"})).`] };
  const docs = isRecord(env.data) && Array.isArray(env.data.documents) ? env.data.documents.filter(isRecord) : [];
  const d = docs[0];
  if (d === undefined) return refused(`no place is called "${place}"`, ["Give a station, a dong with its district, or lat and lon."]);
  return { lat: Number(d.y), lon: Number(d.x), name: [text(d.place_name), text(d.address_name)].filter(Boolean).join(", ") };
}

/** The public holiday a day is in Korea, by name; "" for none, undefined when that could not be learned. */
async function holidayOf(ctx: ConnectorContext, day: string): Promise<string | undefined> {
  const env = await ctx.use("nagerdate_holidays", { country: "KR", year: Number(day.slice(0, 4)) }).catch(() => undefined);
  if (env === undefined || !env.ok || !Array.isArray(env.data)) return undefined;
  return text(env.data.filter(isRecord).find((r) => r.date === day && r.day_off !== false)?.localName);
}

async function openNow(raw: Record<string, unknown>, ctx: ConnectorContext): Promise<Envelope> {
  const v = validateInput(INPUT, raw);
  if (!v.ok) return { ok: false, cause: "bad_request", error: v.errors.join("; ") };
  const a = v.value as { place?: string; lat?: number; lon?: number; kind: string; department?: string; km: number; limit: number };
  const hospital = a.kind === "hospital", department = a.department === undefined ? "" : DEPARTMENTS[a.department.replace(/\s/g, "")];
  if (department === undefined) return refused(`department must be one of ${Object.keys(DEPARTMENTS).join(", ")} (got "${a.department}")`);
  if (a.km !== 1 && a.km !== 3) return refused("km is 1 or 3");
  const at = a.lat !== undefined && a.lon !== undefined ? { lat: a.lat, lon: a.lon, name: `${a.lat}, ${a.lon}` } : a.place ? await pointOf(ctx, a.place) : refused("give place, or lat and lon");
  if (!("lat" in at)) return at as Envelope;
  const point = at as { lat: number; lon: number; name: string };
  const open: Row[] = [];
  let last: Envelope | undefined, total = 0, more = false;
  const ask = (page: number, order: "accuracy" | "distance", holidayY = ""): Promise<Envelope> => {
    const form = { lat: String(point.lat), lon: String(point.lon), emogdesc: "", silson24: "N", radius: String(a.km), order, currentPageNum: String(page),
      ...(hospital ? { emogemdv: "", prtcode: a.department === undefined ? "" : department, bscddesc: "", emogeryn: "", emogbaby: "" } : { holidayY }) };
    return ctx.get("egen", `/egen/retrieve_${hospital ? "hospital" : "pharmacy"}_list.do`, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded; charset=UTF-8" }, body: new URLSearchParams(form).toString() });
  };
  const listOf = (env: Envelope): Row[] | undefined => (isRecord(env.data) && Array.isArray(env.data.list) ? env.data.list.filter(isRecord) : undefined);
  for (let page = 1; page <= MOST_PAGES; page++) {
    const env = await ask(page, "accuracy");
    if (!env.ok) return env;
    const list = listOf(env);
    if (list === undefined) return { ...env, ok: false, data: undefined, cause: "upstream_error", error: "e-gen.or.kr did not answer with its list (the portal may have changed)." };
    last = env; total = Number(list[0]?.TOTAL_CNT ?? total);
    const here = list.filter((r) => r.OPERATIONYN === "Y");
    open.push(...here);
    // The open ones come first: a page with a closed one is the last that matters.
    if (here.length < list.length || list.length < PAGE) break;
    more = page === MOST_PAGES;
  }
  const day = new Date(ctx.now() + 9 * 36e5).toISOString().slice(0, 10), holiday = await holidayOf(ctx, day);
  // On 1 January 2027 every clinic of Haeundae was given with its hours of a Friday; 27 of its 88 pharmacies open on holidays.
  const today = holiday ? "HOLIDAY" : DAYS[new Date(ctx.now() + 9 * 36e5).getUTCDay()]!;
  const shown = (r: Row): Row => ({
    name: text(r.TITLE), km: Number(r.DISTANCE2), hours_today: text(r[today]) || null, ...(!holiday && text(r.HOLIDAY) !== "" ? { hours_on_holidays: text(r.HOLIDAY) } : {}),
    phone: text(r.TEL), address: text(r.ADDRROAD), ...(hospital ? { type: text(r.CATEGORY2) } : {}), ...(text(r.OPN_BIGO) !== "" ? { remark: text(r.OPN_BIGO) } : {}),
  });
  const clock = new Date(ctx.now() + 9 * 36e5).toISOString().slice(11, 16);
  // None open: which of the nearest opens first later today.
  // On a holiday few of the nearest open at all: pharmacies are asked for by that, clinics have no such condition there, but come all at once.
  const looked = open.length > 0 || total === 0 ? [] : [await ask(1, "distance", holiday ? "Y" : "")];
  const near = looked.filter((e) => e.ok).flatMap((e) => listOf(e) ?? []);
  const next = near.length > 0 ? near.filter((r) => /^\d\d:\d\d/.test(text(r[today])) && text(r[today]).slice(0, 5) > clock)
    .sort((x, y) => text(x[today]).slice(0, 5).localeCompare(text(y[today]).slice(0, 5)) || Number(x.DISTANCE2) - Number(y.DISTANCE2)).slice(0, 5).map(shown) : [];
  open.sort((x, y) => Number(x.DISTANCE2) - Number(y.DISTANCE2));
  const shut = holiday ? open.filter((r) => closedByRemark(text(r.OPN_BIGO), day, holiday)) : [], truly = open.filter((r) => !shut.includes(r));
  const rows = truly.slice(0, Math.min(50, Math.max(1, a.limit))).map(shown);
  const { data: _d, ...rest } = last!;
  const notes = [`Open at ${clock} (KST), as the places reported their hours: tell the user to call before going`,
    ...(rows.length === 0 ? [`None of the ${total} within ${a.km} km is open now${a.km === 1 ? "; try km: 3" : hospital ? "; an emergency room (응급실) is open day and night: call 119" : "; 119 tells which pharmacy is open at night, and common medicines are sold in 24-hour convenience stores"}`] : []),
    ...(holiday ? [`Today is a public holiday (${holiday}): hours_today are the hours each place gives for holidays, and one without them is most likely closed today`] : []),
    ...(shut.length > 0 ? [`remark_says_closed_today: the portal counts ${shut.length === 1 ? "this one" : `these ${shut.length}`} as open, but the place's own remark says that it is closed today, so open_now and list leave ${shut.length === 1 ? "it" : "them"} out`] : []),
    ...(next.length > 0 ? [`opens_next: of the ${near.length} nearest${holiday && !hospital ? " that open on holidays" : ""}, the ones that open first later today${holiday === undefined ? " (whether today is a public holiday could not be looked up: on one go by hours_on_holidays)" : ""}`]
      : holiday && near.length > 0 ? [`none of the ${near.length} nearest gives hours for later today: 129 and 119 tell which clinic or pharmacy is on duty`] : []),
    ...(more ? ["there are more than listed"] : truly.length > rows.length ? [`the nearest ${rows.length} of ${truly.length}; limit gives more`] : [])];
  return { ...rest, params: { near: point.name, kind: a.kind, km: a.km }, data: { near: point.name, open_now: truly.length, of: total, list: rows, ...(shut.length > 0 ? { remark_says_closed_today: shut.slice(0, 5).map(shown) } : {}), ...(next.length > 0 ? { opens_next: next } : {}) }, note: notes.join(". ") };
}

export const egen: ConnectorModule = {
  tools: {
    open_now: {
      description: "Pharmacies (약국), hospitals and clinics (병원, 의원, 소아과, 치과) that are open at this moment around a place in Korea, nights and holidays too: 지금 문 연 약국, 심야 약국, 휴일 병원, 일요일에 여는 소아과. Nearest first, with today's hours, phone and address, from the emergency-care portal (중앙응급의료센터 E-GEN).",
      input: INPUT, effect: "read", handler: openNow,
    },
  },
};
