// skopenapi_transit_routes and skopenapi_travel_time: the way between two places given by their names. The provider takes coordinates only,
// and answers 9,000 to 40,000 characters of map lines, codes and walking directions: one call here looks both names up and
// gives each route as its rides and walks. The free plan has 10 routes a day, so a wrong place must be seen at once: the
// answer says which places it took.
import type { ConnectorContext, ConnectorModule } from "../src/connectors/api.js";
import { asObject as obj, bad, tool } from "../src/connectors/helpers.js";
import type { InputField } from "../src/connectors/schema.js";
import type { Envelope } from "../src/core/types.js";

const LON = ["string", "number"] as const;
const ENDS: Record<string, InputField> = {
  from: { type: "string", description: "Where it starts: a place, station, building or address in Korea by name, e.g. 강남역, 정부세종청사, 서울 마포구 월드컵북로 396. Name the city too where the name is not the only one (부산 서면)." },
  to: { type: "string", description: "Where it goes, by name in the same way." },
  start_lon: { type: LON, description: "Start longitude (WGS84), with start_lat, instead of from." },
  start_lat: { type: LON, description: "Start latitude." },
  end_lon: { type: LON, description: "Destination longitude, with end_lat, instead of to." },
  end_lat: { type: LON, description: "Destination latitude." },
};
const TRANSIT: Record<string, InputField> = {
  ...ENDS,
  count: { type: "integer", default: 3, description: "Routes, 1-10" },
};
const DRIVE: Record<string, InputField> = {
  ...ENDS,
  by: { type: "string", enum: ["car", "walk"], default: "car", words: { drive: "car", driving: "car", taxi: "car", 자동차: "car", 차: "car", 택시: "car", walking: "walk", foot: "walk", 도보: "walk" }, description: "car (default; taxi fare too) or walk" },
  depart_at: { type: "string", description: "By car: when it leaves, e.g. 2026-12-28T08:00 (Korean time): the usual traffic of that time. Left out: the traffic now." },
  arrive_by: { type: "string", description: "By car: when it must be there, instead of depart_at; the answer says when to leave." },
};
type Rec = Record<string, unknown>;
type Spot = { lon: string; lat: string; name: string; address?: string };
const list = (v: unknown): Rec[] => (Array.isArray(v) ? v.map(obj) : []);
const num = (v: unknown): number => (typeof v === "number" && Number.isFinite(v) ? v : 0);
const minutes = (s: unknown): number => Math.round(num(s) / 60);

const plain = (p: Rec | undefined): string => String(p?.name ?? "").replace(/\[.*$/, "").trim();
/**
 * The place the name means: the search's first, which is the best known one. For public transit a railway station that is an
 * underground one too is the underground one: from the point of 서울역's trains the router walked 1.2 km around the tracks, and
 * said 63 minutes to 잠실 for a way of 50.
 */
async function find(ctx: ConnectorContext, name: string, transit: boolean): Promise<Spot | { failed: Envelope }> {
  const r = await ctx.get("skopenapi", "/tmap/pois", { params: { version: "1", searchKeyword: name, count: transit ? "8" : "1", page: "1" } });
  if (!r.ok) return { failed: r };
  const all = list(obj(obj(obj(r.data).searchPoiInfo).pois).poi), first = all[0];
  const p = transit && first?.lowerBizName === "기차역" && !/KTX|SRT/i.test(name) ? all.find((x) => x.lowerBizName === "지하철역" && plain(x) === plain(first)) ?? first : first;
  if (p === undefined || !p.frontLat || !p.frontLon) return { failed: { ...bad(`no place in Korea was found under "${name}"; no route was asked for`), next_steps: ["Call again with the name as a map has it, with its city (부산 서면), or with an address.", `kakao_places({ query: ${JSON.stringify(name)} }) searches another map; its x is the longitude and y the latitude.`] } };
  const address = [p.upperAddrName, p.middleAddrName, p.lowerAddrName].filter((x) => typeof x === "string" && x !== "").join(" ");
  return { lon: String(p.frontLon), lat: String(p.frontLat), name: String(p.name ?? name), ...(address ? { address } : {}) };
}

/** Google Maps' own page of the same way: departure times with the waiting, in any country, and no daily number of calls. */
const googleMaps = (from: string, to: string): string => `read_url({ url: "https://www.google.com/maps/dir/?api=1&hl=ko&origin=${encodeURIComponent(from)}&destination=${encodeURIComponent(to)}&travelmode=transit", render: "always" })`;

function leg(l: Rec): Rec {
  const by = String(l.mode ?? ""), stops = list(obj(l.passStopList).stations).length;
  const from = obj(l.start).name, to = obj(l.end).name;
  if (by === "WALK") return { by, to, minutes: minutes(l.sectionTime), meters: num(l.distance) };
  const others = [...new Set(list(l.Lane).map((x) => x.route))].filter((x) => x !== l.route);
  return {
    by, line: l.route, from, to, minutes: minutes(l.sectionTime), ...(stops > 1 ? { stops: stops - 1 } : {}),
    ...(num(l.routePayment) > 0 ? { fare_won: num(l.routePayment) } : {}), ...(others.length > 0 ? { or_line: others } : {}),
    // What the provider says of the line at this moment; a night's question about the morning is no reason to leave it out.
    ...(l.service === 0 ? { running_now: false } : {}),
  };
}

/** Both ends of the way asked for, or the answer that says which is missing or not found. */
async function endsOf(a: Rec, ctx: ConnectorContext, name: string): Promise<[Spot, Spot] | { failed: Envelope }> {
  const transit = name === "transit_routes";
  const ends: Spot[] = [];
  const wanted = [[a.from, a.start_lon, a.start_lat, "from (the start's name)"], [a.to, a.end_lon, a.end_lat, "to (the destination's name)"]] as const;
  for (const [name, lon, lat, says] of wanted) if ((lon === undefined || lat === undefined) && !String(name ?? "").trim()) return { failed: { ...bad(`${says} is missing; nothing was sent`), next_steps: [`Call skopenapi_${name} again with both names, e.g. { from: "강남역", to: "서울역" }.`] } };
  const found = await Promise.all(wanted.map(([name, lon, lat]) => (lon !== undefined && lat !== undefined ? { lon: String(lon), lat: String(lat), name: `${lat}, ${lon}` } : find(ctx, String(name).trim(), transit))));
  for (const f of found) if ("failed" in f) return f; else ends.push(f);
  return ends as [Spot, Spot];
}
const shown = (s: Spot): string => (s.address ? `${s.name} (${s.address})` : s.name);
const JSON_TYPE = { "content-type": "application/json" };

async function routes(a: Rec, ctx: ConnectorContext): Promise<Envelope> {
  const ends = await endsOf(a, ctx, "transit_routes");
  if ("failed" in ends) return ends.failed;
  const [from, to] = ends;
  const ask = (path: string): Promise<Envelope> => ctx.get("skopenapi", path, { method: "POST", headers: JSON_TYPE,
    body: { startX: from.lon, startY: from.lat, endX: to.lon, endY: to.lat, count: Math.max(1, Math.min(Number(a.count), 10)), lang: 0, format: "json" } });
  const maps = googleMaps(a.start_lon !== undefined ? `${from.lat},${from.lon}` : String(a.from), a.end_lon !== undefined ? `${to.lat},${to.lon}` : String(a.to));
  const full = await ask("/transit/routes");
  // The day's routes are used up: the summary has a count of its own, with the time and the fare and not the lines.
  const brief = !full.ok && full.cause === "rate_limited" ? await ask("/transit/routes/sub") : undefined;
  const r = brief?.ok ? brief : full;
  if (!r.ok) return { ...r, next_steps: [`Google Maps has the same way with its departure times: ${maps}.`, ...(Array.isArray(r.next_steps) ? r.next_steps : [])] };
  const said = obj(obj(r.data).result), plans = list(obj(obj(obj(r.data).metaData).plan).itineraries);
  const data = plans.map((p, i) => ({
    route: i + 1, minutes: minutes(p.totalTime), fare_won: obj(obj(p.fare).regular).totalFare ?? null, transfers: num(p.transferCount), walk_meters: num(p.totalWalkDistance), ...(brief?.ok ? {} : { legs: list(p.legs).map(leg) }),
  }));
  return {
    ...r, data, from: shown(from), to: shown(to),
    note: data.length === 0 ? `No route: ${typeof said.message === "string" ? said.message : "the provider found none between these places"}. Places under 700 m apart are walked.`
      : `minutes are rides and walks: waiting for a bus, a train or a flight is not in them. fare_won is for one adult.${brief?.ok ? " The lines are missing: the day's 10 full routes are used up." : ""} Departure times${brief?.ok ? " and the lines" : ""}: ${maps}. Free seats: letskorail.com (KTX), etk.srail.kr (SRT), kobus.co.kr (express buses).`,
  };
}

/** "2026-12-28T08:00" or "2026-12-28 08:00" as the provider wants it, Korean time where no zone is given; undefined when it is no time. */
function moment(v: unknown): string | undefined {
  const m = /^(\d{4}-\d{2}-\d{2})[T ](\d{2}:\d{2})(?::(\d{2}))?(?:\.\d+)?(Z|[+-]\d{2}:?\d{2})?$/.exec(String(v).trim());
  if (!m) return undefined;
  const zone = m[4] === undefined ? "+0900" : m[4] === "Z" ? "+0000" : m[4].replace(":", "");
  return Number.isNaN(Date.parse(`${m[1]}T${m[2]}:00Z`)) ? undefined : `${m[1]}T${m[2]}:${m[3] ?? "00"}${zone}`;
}

async function drive(a: Rec, ctx: ConnectorContext): Promise<Envelope> {
  const asked = a.depart_at ?? a.arrive_by, at = asked === undefined ? undefined : moment(asked);
  if (a.depart_at !== undefined && a.arrive_by !== undefined) return { ...bad("depart_at and arrive_by exclude each other; nothing was sent"), next_steps: ["Call again with one of them."] };
  if (asked !== undefined && at === undefined) return { ...bad(`${JSON.stringify(asked)} is no time; nothing was sent`), next_steps: ["Write it like 2026-12-28T08:00 (Korean time)."] };
  if (a.by === "walk" && at !== undefined) return { ...bad("a walk takes as long at any time: depart_at and arrive_by are for by: \"car\"; nothing was sent"), next_steps: ["Call again without the time."] };
  const ends = await endsOf(a, ctx, "travel_time");
  if ("failed" in ends) return ends.failed;
  const [from, to] = ends, points = { startX: from.lon, startY: from.lat, endX: to.lon, endY: to.lat };
  const post = (path: string, params: Rec, body: Rec): Promise<Envelope> => ctx.get("skopenapi", path, { method: "POST", headers: JSON_TYPE, params: { version: "1", ...params }, body });
  // The provider's "departure" predicts when to leave for a time to be there, and its "arrival" when one gets there.
  const r = a.by === "walk" ? await post("/tmap/routes/pedestrian", {}, { ...points, startName: "start", endName: "end" })
    : at === undefined ? await post("/tmap/routes", {}, { ...points, totalValue: 2 })
      : await post("/tmap/routes/prediction", { totalValue: "2" }, { routesInfo: { departure: { name: "start", lon: from.lon, lat: from.lat }, destination: { name: "end", lon: to.lon, lat: to.lat }, predictionType: a.arrive_by !== undefined ? "departure" : "arrival", predictionTime: at } });
  if (!r.ok) return r;
  const p = list(obj(r.data).features).map((f) => obj(f.properties)).find((x) => x.totalTime !== undefined);
  if (p === undefined) return { ...r, data: null, from: shown(from), to: shown(to), note: "The provider found no way between these places." };
  return {
    ...r, from: shown(from), to: shown(to),
    data: {
      by: a.by, minutes: minutes(p.totalTime), km: Math.round(num(p.totalDistance) / 100) / 10,
      ...(a.by === "car" ? { toll_won: num(p.totalFare), taxi_fare_won: num(p.taxiFare) } : {}),
      ...(typeof p.departureTime === "string" ? { depart: p.departureTime, arrive: p.arrivalTime } : {}),
    },
    note: a.by === "walk" ? "The shortest usual walk." : at !== undefined ? "A forecast from the usual traffic of that weekday and hour." : "With the traffic of this moment; depart_at or arrive_by gives another time. The taxi fare is the provider's estimate.",
  };
}

export const skopenapi: ConnectorModule = {
  tools: {
    transit_routes: tool(TRANSIT, "Korean public transit from one place to another by name (길찾기, 대중교통, 서울에서 부산 가는 법): bus, subway, express and intercity buses (고속버스, 시외버스), KTX and SRT, flights. "
      + "Each route: minutes, fare_won, transfers, walk_meters and its legs (by, line, from, to, minutes, stops, or_line: other lines that do as well). 10 calls a day on the free plan, then times and fares only. Walking all the way, or by car: skopenapi_travel_time.", routes),
    travel_time: tool(DRIVE, "How long it takes on foot, by car or by taxi from one place in Korea to another by name (걸어서 몇 분, 자동차 길찾기, 소요 시간, 거리, 통행료, 택시비): minutes, km, toll_won, taxi_fare_won. "
      + "With depart_at or arrive_by a forecast for that time: \"when must I leave to be there by 8 on Monday\".", drive),
  },
};
