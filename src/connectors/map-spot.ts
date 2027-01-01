import type { ConnectorContext } from "./api.js";
import { isRecord } from "../core/util.js";
import { standsIn, stem } from "./korean-names.js";

export interface MapSpot { name: string; y: number; x: number }

const TOGETHER_M = 1500;
const apart = (a: MapSpot, b: MapSpot): number => Math.hypot((a.y - b.y) * 111_000, (a.x - b.x) * 88_000);

interface Station extends MapSpot { said: string; line: string }
/** The stations of just this name (양평역, not 양평역사거리), each line of one apart, as Kakao Map orders them. */
async function stationsOf(ctx: ConnectorContext, station: string, query: string): Promise<Station[]> {
  const env = await ctx.get("kakao", "/v2/local/search/keyword.json", { params: { query, size: "15" } });
  return (env.ok && isRecord(env.data) && Array.isArray(env.data.documents) ? env.data.documents.filter(isRecord) : []).flatMap((d) => {
    const name = String(d.place_name ?? ""), kind = String(d.category_name ?? "");
    return /지하철|전철|기차역/.test(kind) && name.split(" ")[0] === station ? [{ name: station, said: String(d.address_name ?? ""), line: `${name} ${kind}`, y: Number(d.y), x: Number(d.x) }] : [];
  });
}
/** 부산 of "부산 연제구 연산동 1416-2", 김포시 of "경기 김포시 마산동 641-3": the word to put before a station of a shared name. */
const cityOf = (address: string): string => { const w = address.split(" "); return /^(?:서울|부산|대구|인천|광주|대전|울산|세종)/.test(w[0]!) ? w[0]! : w[1] ?? w[0]!; };
/** What to say of the stations of this name in other cities; "" where there is none. */
const elsewhere = (all: Station[], at: { y: number; x: number }): string => {
  const cities = [...new Set(all.filter((s) => apart(s, { name: "", ...at }) > TOGETHER_M).map((s) => cityOf(s.said)))];
  return cities.length === 0 ? "" : `; NOT the ${all[0]!.name} of ${cities.slice(0, 4).join(", ")}: if that is meant, near: ${cities.slice(0, 4).map((c) => `"${c} ${all[0]!.name}"`).join(" or ")}`;
};
/** For a site that knows a station by itself: the address it stands at, and the others of its name. "" without a Kakao key or for a name of two words. */
export async function stationSaid(ctx: ConnectorContext, asked: string, at: { y: number; x: number }): Promise<string> {
  if (!/^\S+역$/.test(asked.trim()) || !ctx.usable("kakao")) return "";
  const all = await stationsOf(ctx, asked.trim(), asked.trim()), own = all.find((s) => apart(s, { name: "", ...at }) <= TOGETHER_M);
  return own === undefined ? "" : ` (${own.said}${elsewhere(all, at)})`;
}
/**
 * A station by its name, or with its city or its line (창원 마산역, 양평역 경의중앙선, 양평역 서울 5호선): the one all of those words fit, in its
 * address or its line. The real estate sites have one 마산역 only, in 김포, and put both 양평역 on one point in 영등포구.
 */
export async function mapStation(ctx: ConnectorContext, asked: string, alone = false): Promise<MapSpot | undefined> {
  const words = asked.trim().split(/\s+/), station = words.filter((w) => /^\S+역$/.test(w)).at(-1), rest = words.filter((w) => w !== station);
  if (station === undefined || (rest.length === 0 && !alone) || !ctx.usable("kakao")) return undefined;
  const all = await stationsOf(ctx, station, [...rest, station].join(" ")), found = all.filter((s) => rest.every((w) => standsIn(s.said, stem(w)) || s.line.includes(w))), first = found[0];
  if (first === undefined || (rest.length > 0 && found.some((p) => apart(p, first) > TOGETHER_M))) return undefined;
  return { name: `${station} (${first.said}, by Kakao Map${rest.length === 0 ? elsewhere(all, first) : ""})`, y: first.y, x: first.x };
}

/**
 * A place no real estate site knows by name (코엑스, 여의도 한강공원, 일산 후곡마을, an address), from Kakao Map.
 * The place of just that name is meant; without one, the middle of what is found, when it stands close together.
 * Undefined without a Kakao key, or when nothing fits: the caller's own refusal stands.
 */
export async function mapSpot(ctx: ConnectorContext, asked: string): Promise<MapSpot | undefined> {
  const text = asked.trim(), plain = (s: unknown): string => String(s ?? "").replace(/\s/g, "");
  if (text.length < 2 || !ctx.usable("kakao")) return undefined;
  const station = await mapStation(ctx, text, true); if (station !== undefined) return station;
  const find = async (path: string): Promise<Array<MapSpot & { said: string; group: string }>> => {
    const env = await ctx.get("kakao", path, { params: { query: text, size: "5" } }), list = env.ok && isRecord(env.data) && Array.isArray(env.data.documents) ? env.data.documents.filter(isRecord) : [];
    return list.map((d) => ({ name: String(d.place_name ?? d.address_name ?? ""), said: String(d.address_name ?? ""), group: String(d.category_group_name ?? ""), y: Number(d.y), x: Number(d.x) })).filter((d) => d.y > 32 && d.x > 120);
  };
  const from = (p: MapSpot & { said: string }, name: string): MapSpot => ({ name: `${name} (${p.said}, by Kakao Map)`, y: p.y, x: p.x });
  if (/\d/.test(text) && /(?:로|길|동|리|가)\s*(?:산\s*)?\d/.test(text)) { const at = (await find("/v2/local/search/address.json"))[0]; if (at !== undefined) return from(at, text); }
  const found = await find("/v2/local/search/keyword.json"), same = found.filter((p) => plain(p.name) === plain(text));
  if (same.length > 0) return same.every((p) => apart(p, same[0]!) <= TOGETHER_M) ? from(same[0]!, same[0]!.name) : undefined;
  // 연세대, 부산대, 이대: the school itself comes first, then its gates, hospital and other campuses.
  const school = found[0];
  if (/대(?:학교?)?$/.test(text) && school !== undefined && school.group === "학교" && /대학교|대학/.test(school.name)) {
    const other = found.filter((p) => p.group === "학교" && apart(p, school) > TOGETHER_M);
    return { name: `${school.name} (${school.said}, by Kakao Map${other.length > 0 ? `; NOT ${other.slice(0, 3).map((p) => `${p.name}, ${p.said}`).join(", ")}: if that is meant, give its name as near` : ""})`, y: school.y, x: school.x };
  }
  if (found.length < 2 || found.some((p) => apart(p, found[0]!) > TOGETHER_M)) return undefined;
  const mean = (k: "y" | "x"): number => Math.round((found.reduce((n, p) => n + p[k], 0) / found.length) * 1e6) / 1e6;
  return { name: `${text} (the middle of ${found.slice(0, 3).map((p) => p.name).join(", ")}; ${found[0]!.said}, by Kakao Map: check that it is the place meant)`, y: mean("y"), x: mean("x") };
}

/**
 * The sight or park Kakao Map puts first for a name a real estate site took for a complex: 남산타워 was an 아파트 in 부산, 경포대 the
 * 경포대신도브래뉴 of 송정동, 석촌호수 a 주상복합. Undefined for the name of a complex (은마, 반포자이), whose own entry comes first there.
 */
export async function mapSight(ctx: ConnectorContext, asked: string): Promise<MapSpot | undefined> {
  const text = asked.trim(), plain = (s: unknown): string => String(s ?? "").replace(/\s/g, "");
  if (text.length < 2 || /\d|(?:아파트|오피스텔|주상복합|빌라)$/.test(text) || !ctx.usable("kakao")) return undefined;
  const env = await ctx.get("kakao", "/v2/local/search/keyword.json", { params: { query: text, size: "5" } }), list = env.ok && isRecord(env.data) && Array.isArray(env.data.documents) ? env.data.documents.filter(isRecord) : [];
  const first = list[0], home = (d: Record<string, unknown>): boolean => /^부동산/.test(String(d.category_name ?? "")) && plain(d.place_name).replace(/아파트$/, "") === plain(text);
  if (first === undefined || !/^여행 > (?:관광,명소|공원(?: >|$))/.test(String(first.category_name ?? "")) || list.some(home) || !(Number(first.y) > 32) || !(Number(first.x) > 120)) return undefined;
  if (!text.split(/\s+/).slice(0, -1).every((w) => standsIn(String(first.address_name), stem(w)) || plain(first.place_name).includes(w))) return undefined;
  return { name: `${String(first.place_name)} (${String(first.address_name)}, by Kakao Map)`, y: Number(first.y), x: Number(first.x) };
}

/**
 * For a tool that goes by district: the 동, 읍 or 면 in which the places of this name stand (석촌호수: 서울 송파구 잠실동), the first of the map
 * first. Its refusal named near, which the tool has not.
 */
export async function mapDistricts(ctx: ConnectorContext, asked: string): Promise<Array<{ place: string; district: string }>> {
  const query = asked.trim().replace(/\s*(?:근처|주변|인근|일대)$/, ""); if (query.length < 2 || !ctx.usable("kakao")) return [];
  const env = await ctx.get("kakao", "/v2/local/search/keyword.json", { params: { query, size: "5" } }), list = env.ok && isRecord(env.data) && Array.isArray(env.data.documents) ? env.data.documents.filter(isRecord) : [], out = new Map<string, string>();
  for (const d of list) { const district = /^(.*?\S+(?:동|읍|면|가|로)(?:\s+\S+리)?)(?=\s|$)/.exec(String(d.address_name ?? "").replace(/\s+(?:산\s*)?\d[\d-]*$/, ""))?.[1]; if (district !== undefined && !out.has(district)) out.set(district, String(d.place_name ?? "")); }
  return [...out].slice(0, 3).map(([district, place]) => ({ place, district }));
}

/** How many letters differ, one put in, left out or changed at a time. */
function lettersApart(a: string, b: string): number {
  let row = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) { const next = [i]; for (let j = 1; j <= b.length; j++) next.push(Math.min(row[j]! + 1, next[j - 1]! + 1, row[j - 1]! + (a[i - 1] === b[j - 1] ? 0 : 1))); row = next; }
  return row[b.length]!;
}
/**
 * The name of a complex as Kakao Map spells it, for one written a letter wrong (잠실엘쓰, 도곡랙슬, 래미안대치펠리스): the real estate sites find
 * nothing for those. Only a home, and only a name that near: one letter in five may differ. Undefined for a name spelled right.
 */
export async function mapSpelling(ctx: ConnectorContext, asked: string): Promise<string | undefined> {
  const bare = (s: string): string => s.replace(/\s|아파트$/g, ""), said = bare(asked.trim()); if (said.length < 4 || !ctx.usable("kakao")) return undefined;
  const env = await ctx.get("kakao", "/v2/local/search/keyword.json", { params: { query: asked.trim(), size: "5" } }), list = env.ok && isRecord(env.data) && Array.isArray(env.data.documents) ? env.data.documents.filter(isRecord) : [];
  for (const d of list) {
    if (!/^부동산 > 주거시설/.test(String(d.category_name ?? ""))) continue;
    const full = bare(String(d.place_name ?? "")), name = /\d+단지$/.test(said) ? full : full.replace(/\d+단지$/, ""), apart = lettersApart(said, name);
    if (apart > 0 && apart <= Math.max(1, Math.floor(said.length / 5)) && (said.match(/\d+/g) ?? []).join() === (name.match(/\d+/g) ?? []).join()) return name;
  }
  return undefined;
}

/** For a refusal: the places Kakao Map has for a name that is no one place (대전 성심당 has six shops), each to be given as near. "" when it has none. */
export async function mapOffers(ctx: ConnectorContext, asked: string): Promise<string> {
  const query = asked.trim().replace(/\s*(?:근처|주변|인근|일대)$/, ""); if (query.length < 2 || !ctx.usable("kakao")) return "";
  const env = await ctx.get("kakao", "/v2/local/search/keyword.json", { params: { query, size: "5" } }), list = env.ok && isRecord(env.data) && Array.isArray(env.data.documents) ? env.data.documents.filter(isRecord) : [];
  return list.length === 0 ? "" : ` Kakao Map has ${list.map((d) => `${String(d.place_name)} (${String(d.address_name)})`).join(", ")}: if one of these is meant, give its name or address as near.`;
}
