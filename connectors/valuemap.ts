// valuemap: what 밸류맵 (valueupmap.com) keeps and the apartment sites do not: sales of land, houses, buildings, factories
// and shops with their lot numbers, and what is known of a lot. No public API; these are the addresses of its own map.
// Its answers carry names and phone numbers of agents: left out here.
import { dayOfMonth } from "../src/connectors/dated.js";
import { validateInput } from "../src/connectors/input.js";
import type { ConnectorContext, ConnectorModule } from "../src/connectors/api.js";
import { mapDistricts, mapOffers, mapSpot } from "../src/connectors/map-spot.js";
import type { InputField } from "../src/connectors/schema.js";
import type { Envelope } from "../src/core/types.js";
import { isRecord } from "../src/core/util.js";
import { newTown, newTownName, formerlySaid, regionsNamed } from "./datagokr-regions.js";
import { cancelledSales, type Sale } from "./ministry-deals.js";

type Row = Record<string, unknown>;
type Args = Record<string, unknown>;
export interface District { code: string; name: string; y: number; x: number }
export interface Area { name: string; codes: string[]; parts: District[] }
export const isArea = (x: Area | Envelope): x is Area => Array.isArray((x as Area).parts);
export interface Box { south: number; west: number; north: number; east: number }

const PYEONG = 3.305785, LAT_KM = 111, LNG_KM = 88;
/** The map refuses a box wider than this ("illegal distance" from about 9 km a side). */
const BOX_KM = 7.8, MOST_BOXES = 14;
/** A district is known by its middle: this much around it is read with it. */
const MARGIN_KM = 1.6;
const bad = (error: string, next?: string[]): Envelope => ({ ok: false, cause: "bad_request", error, ...(next ? { next_steps: next } : {}) }) as Envelope;
const num = (x: unknown): number | null => (typeof x === "number" && Number.isFinite(x) ? x : null);
const label = (x: unknown): string | null => { const s = isRecord(x) ? String(x.label ?? x.code ?? "").trim() : ""; return s === "" ? null : s; };
const kst = (ctx: ConnectorContext, days = 0): string => new Date(ctx.now() + 9 * 3_600_000 + days * 86_400_000).toISOString().slice(0, 10);
const DAY = /^20\d{2}-(?:0[1-9]|1[0-2])-(?:0[1-9]|[12]\d|3[01])$/;
const perPyeong = (m2: unknown): number | null => { const n = num(m2); return n === null ? null : Math.round(n * PYEONG); };

const KINDS: Readonly<Record<string, string>> = { 토지: "LAND", 단독다가구: "HOUSING", 건물: "BUILDING", 공장창고: "FACTORY", 상가: "STORE" };
const KIND_WORDS = { 땅: "토지", land: "토지", 농지: "토지", 임야: "토지", 단독: "단독다가구", 다가구: "단독다가구", 단독주택: "단독다가구", 주택: "단독다가구", 상가주택: "단독다가구", house: "단독다가구", 빌딩: "건물", 꼬마빌딩: "건물", 상업업무: "건물", 근린: "건물", building: "건물", 공장: "공장창고", 창고: "공장창고", "공장/창고": "공장창고", factory: "공장창고", store: "상가", 점포: "상가", LAND: "토지", HOUSING: "단독다가구", BUILDING: "건물", FACTORY: "공장창고", STORE: "상가" };
const list = (names: string): Record<string, string> => Object.fromEntries(names.split(" ").map((x) => x.split(":") as [string, string]));
const JIMOK = list("대:C08 전:C01 답:C02 과수원:C03 목장:C04 임야:C05 광천지:C06 염전:C07 공장:C09 학교:C10 주차장:C11 주유소:C12 창고:C13 도로:C14 철도:C15 제방:C16 하천:C17 구거:C18 유지:C19 양어장:C20 수도:C21 공원:C22 체육:C23 유원지:C24 종교:C25 사적지:C26 묘지:C27 잡종지:C28");
const ZONES = list("제1종전용주거:C11 제2종전용주거:C12 제1종일반주거:C13 제2종일반주거:C14 제3종일반주거:C15 준주거:C16 중심상업:C21 일반상업:C22 근린상업:C23 유통상업:C24 전용공업:C31 일반공업:C32 준공업:C33 보전녹지:C41 생산녹지:C42 자연녹지:C43 개발제한:C44 관리지역:C61 보전관리:C62 생산관리:C63 계획관리:C64 농림지역:C71 자연환경:C81");
const ZONE_WORDS = { "1종전주": "제1종전용주거", "2종전주": "제2종전용주거", "1종일주": "제1종일반주거", "2종일주": "제2종일반주거", "3종일주": "제3종일반주거", "1종일반주거": "제1종일반주거", "2종일반주거": "제2종일반주거", "3종일반주거": "제3종일반주거", 그린벨트: "개발제한", 개발제한구역: "개발제한", 농림: "농림지역", ...Object.fromEntries(Object.keys(ZONES).filter((z) => !z.endsWith("지역")).map((z) => [`${z}지역`, z])) };

async function read(ctx: ConnectorContext, path: string, params: Record<string, string>): Promise<Envelope> {
  const env = await ctx.get("valuemap", `/api/${path}`, { params });
  if (env.ok || env.status !== 401) return env;
  return { ...env, error: `밸류맵 shows this only to those signed in there: ${path}.` };
}
const rowsOf = (env: Envelope): Row[] => (Array.isArray(env.data) ? env.data : isRecord(env.data) && Array.isArray(env.data.contents) ? env.data.contents : []).filter(isRecord);

/** The 동 and 리 of a 시군구, with their codes and middles. */
export async function districtsOf(ctx: ConnectorContext, code: string): Promise<District[] | Envelope> {
  const env = await read(ctx, "properties/districts", { depth: "3", parentDistrictCode: `${code}00000` });
  if (!env.ok) return env;
  return rowsOf(env).map((r) => ({ code: String(r.districtCode ?? ""), name: String(r.district ?? "").trim(), y: Number(r.latitude), x: Number(r.longitude) })).filter((d) => /^\d{10}$/.test(d.code) && d.y > 32 && d.x > 120);
}
const plain = (s: string): string => s.replace(/\s/g, "");
/** 서울 of "서울특별시 …" and of "서울 …"; 중구 of "서울 중구 …". */
const standsFor = (address: string, word: string): boolean => address.split(" ").some((w) => w.startsWith(word.replace(/(?:특별|광역|특별자치)?[시도]$/, "")));
/** The lots and 법정동 Kakao Map knows by an address or a name of a place, the best first. */
export async function byKakao(ctx: ConnectorContext, text: string): Promise<Row[]> {
  if (!ctx.usable("kakao")) return [];
  const env = await ctx.get("kakao", "/v2/local/search/address.json", { params: { query: text, size: "30" } });   // 송정동 is in 14 places: of ten, 부산 and 대구 were left out unsaid
  const docs = env.ok && isRecord(env.data) && Array.isArray(env.data.documents) ? env.data.documents.filter(isRecord) : [];
  return docs.map((d) => (isRecord(d.address) ? d.address : undefined)).filter((a): a is Row => a !== undefined && /^\d{10}$/.test(String(a.b_code ?? "")));
}
/** 성수동 is 성수동1가 and 성수동2가, 양평읍 all its 리, 애월 the 읍, 역삼 the 동. */
export function partsNamed(every: District[], said: string): District[] {
  const rest = plain(said), base = rest.replace(/동$/, ""), ga = new RegExp(`^${base.replace(/[^가-힣0-9]/g, "")}(?:동|로)?\\d+가$`);
  const first = (test: (name: string, d: District) => boolean): District[] => every.filter((d) => test(plain(d.name), d));
  for (const test of [(n: string) => n === rest || n === `${rest}동`, (n: string) => ga.test(n), (n: string, d: District) => { const front = d.name.split(" ")[0]!; return d.name.includes(" ") && (front === rest || front === `${rest}읍` || front === `${rest}면`); }, (n: string) => /리$/.test(rest) && n.endsWith(rest)]) { const hits = first(test); if (hits.length > 0) return hits; }
  return [];
}

/**
 * Shops and offices are sold one by one, and the map has one sale of a whole building, at times an old one: 과천시 별양동 had 63 such contracts
 * in 2026 with the ministry and 2 here, and "0 sales around 과천역" was told as the market.
 */
export function shopsElsewhere(ctx: ConnectorContext, site: string, where: string, from: string, to: string): string {
  // "500 m around 과천역 (경기 과천시 별양동 2, by Kakao Map)" or "서울특별시 강남구 역삼동": the words up to the last 시, 군 or 구, then the 동.
  const words = (/^\d+ m around /.test(where) ? /\(([^(),]*),? by Kakao Map/.exec(where)?.[1] ?? "" : where).split(" "), end = words.findLastIndex((w) => /[시군구]$/.test(w)), region = words.slice(0, end + 1).join(" "), dong = words[end + 1], now = new Date(ctx.now() + 9 * 3_600_000).toISOString().slice(0, 7).replace("-", "");
  const args = { region: region === "" ? "<시 or 구>" : region, ...(region !== "" && dong !== undefined && /[동읍면가로]$/.test(dong) ? { dong } : {}), part: "unit", from, to: to < now ? to : now };
  return `NOT the sales of 상가 and 사무실: they are sold unit by unit, and ${site}. Every one is in datagokr_shop_trades(${JSON.stringify(args)}): use that for prices and for how many`;
}

/** A 구, 시, 군, 읍, 면, 동 or 리 by name. */
export async function areaNamed(ctx: ConnectorContext, said: string): Promise<Area | Envelope> {
  const text = said.trim().replace(/\s+/g, " ");
  const old = formerlySaid(text); if (old !== undefined) return bad(old.error, old.now.map((n) => `region: "${n}"`));
  // 위례 is four 동 of three cities: read together.
  const town = newTown(text);
  if (town !== undefined) {
    const parts: Area[] = []; for (const d of town) { const one = await areaNamed(ctx, d); if (!isArea(one)) return one; parts.push(one); }
    return { name: newTownName(text, town), codes: parts.flatMap((p) => p.codes), parts: parts.flatMap((p) => p.parts) };
  }
  const words = text.split(" "); let refused: Envelope | undefined;
  for (let n = words.length; n > 0; n--) {
    const found = regionsNamed(words.slice(0, n).join(" ")), rest = plain(words.slice(n).join(""));
    if (found.length === 0) continue;
    if (rest === "" && (found.length > 6 || new Set(found.map((r) => r.province)).size > 1)) return bad(`"${text}" stands for ${found.length} districts; one call reads one 구, 시 or 군.`, found.slice(0, 8).map((r) => `region: "${r.province} ${r.name}"`));
    // A 동 of a whole province (부산 명지) or of a name several cities have (중구 을지로): Kakao knows its 구 in one request.
    if (rest !== "" && found.length > 2) { refused = bad(`"${words.slice(0, n).join(" ")}" stands for ${found.length} districts, and "${words.slice(n).join(" ")}" was found in none of them at once. Give its 구, 시 or 군.`, found.slice(0, 8).map((r) => `region: "${r.province} ${r.name} ${words.slice(n).join(" ")}"`)); break; }
    const every: District[] = [];
    for (const r of found) { const got = await districtsOf(ctx, r.code); if (!Array.isArray(got)) return got; every.push(...got); }
    const front = found.length === 1 ? `${found[0]!.province} ${found[0]!.name}` : words.slice(0, n).join(" ");
    if (rest === "") return { name: front, codes: found.map((r) => r.code), parts: every };
    const hits = partsNamed(every, rest);
    if (hits.length === 0) return bad(`${front} has no "${words.slice(n).join(" ")}"; it has: ${[...new Set(every.map((d) => d.name.replace(/ .*$/, "")))].slice(0, 70).join(", ")}.`);
    return { name: `${front} ${words.slice(n).join(" ")}`, codes: hits.map((d) => d.code), parts: hits };
  }
  const last = words.at(-1)!, asked = [text, ...(/로$/.test(last) ? [`${text}1가`] : []), ...(/[동읍면리가로]$/.test(last) ? [] : [`${text}동`, `${text}읍`, `${text}면`])];
  for (const query of asked) {
    // 신사동 is in three 구 of 서울: which one has to be said.
    const known = (await byKakao(ctx, query)).filter((a) => !/0{5}$/.test(String(a.b_code)) && (words.length < 2 || standsFor(String(a.address_name), words[0]!)));
    // Several by that very name: they are told as Kakao has them. Asking the site for the districts of each took a minute, and six at most were told.
    const own = query.split(" ").at(-1)!, isOwn = (a: Row): boolean => String(a.address_name).split(" ").some((w) => w === own || w.replace(/\d+가$/, "") === own), same = known.filter(isOwn);
    const places = [...new Map(same.map((a) => [String(a.b_code).slice(0, 5), String(a.address_name).replace(/(동|로)\d+가$/, "$1")])).values()];
    if (places.length > 1) return bad(`${text} is in ${places.length} places: ${places.join(", ")}. Say which.`, places.slice(0, 8).map((x) => `region: "${x}"`));
    const codes = [...new Set((same.length > 0 ? same : known).map((a) => String(a.b_code).slice(0, 5)))];
    const areas: Area[] = [];
    for (const code of codes.slice(0, 6)) {
      const got = await districtsOf(ctx, code); if (!Array.isArray(got)) return got;
      const hits = partsNamed(got, last), at = known.find((a) => String(a.b_code).startsWith(code))!, where = String(at.address_name).split(" ").slice(0, 2).join(" ");
      if (hits.length > 0) areas.push({ name: `${where} ${last}`, codes: hits.map((d) => d.code), parts: hits });
    }
    if (areas.length === 1) return areas[0]!;
    if (areas.length > 1) return bad(`${text} is in ${areas.length} places: ${areas.map((x) => x.name).join(", ")}. Say which.`, areas.map((x) => `region: "${x.name}"`));
  }
  if (refused !== undefined) return refused;
  const on = await mapDistricts(ctx, text);
  if (on.length > 0) return bad(`"${text}" is no district but a place; Kakao Map has ${on.map((p) => `${p.place} in ${p.district}`).join(", ")}. Ask for the 동 it stands in.`, on.map((p) => `region: "${p.district}"`));
  return bad(`no district is called "${text}". Give the 시, 군 or 구 before a 동, 읍, 면 or 리.`, ['region: "강남구 역삼동"', 'region: "양평군 양평읍"', "a tool that has near takes a station, an address or any place on Kakao Map there, with within_m"]);
}

/** Boxes the map accepts that hold every part of an area: rows from south to north, each cut from west to east. */
export function boxesOver(parts: ReadonlyArray<{ y: number; x: number }>): Box[] {
  const high = (BOX_KM - 2 * MARGIN_KM) / LAT_KM, wide = (BOX_KM - 2 * MARGIN_KM) / LNG_KM, my = MARGIN_KM / LAT_KM, mx = MARGIN_KM / LNG_KM;
  let left = [...parts].sort((a, b) => a.y - b.y); const out: Box[] = [];
  while (left.length > 0) {
    const south = left[0]!.y, row = left.filter((d) => d.y <= south + high).sort((a, b) => a.x - b.x); left = left.filter((d) => d.y > south + high);
    for (let rest = row; rest.length > 0;) {
      const west = rest[0]!.x, own = rest.filter((d) => d.x <= west + wide); rest = rest.filter((d) => d.x > west + wide);
      out.push({ south: Math.min(...own.map((d) => d.y)) - my, north: Math.max(...own.map((d) => d.y)) + my, west: west - mx, east: own.at(-1)!.x + mx });
    }
  }
  return out;
}
/** One 동 or a few by their real outline; a whole 구 by the middles of its 동. */
export async function boxesFor(ctx: ConnectorContext, area: Area): Promise<Box[]> {
  if (area.parts.length > 3) return boxesOver(area.parts);
  const points: Array<{ y: number; x: number }> = [];
  const walk = (v: unknown): void => { if (!Array.isArray(v)) return; if (v.length >= 2 && typeof v[0] === "number" && typeof v[1] === "number") points.push({ x: v[0], y: v[1] }); else v.forEach(walk); };
  for (const d of area.parts) { const env = await read(ctx, "properties/cadastrals/districts/polygons", { depth: "3", districtCode: d.code }); if (!env.ok) return boxesOver(area.parts); walk(isRecord(env.data) ? env.data.polygons ?? env.data : env.data); }
  if (points.length < 3) return boxesOver(area.parts);
  let south = Infinity, north = -Infinity, west = Infinity, east = -Infinity;
  for (const p of points) { south = Math.min(south, p.y); north = Math.max(north, p.y); west = Math.min(west, p.x); east = Math.max(east, p.x); }
  const rows = Math.ceil(((north - south) * LAT_KM) / BOX_KM) || 1, cols = Math.ceil(((east - west) * LNG_KM) / BOX_KM) || 1, dy = (north - south) / rows, dx = (east - west) / cols;
  return Array.from({ length: rows * cols }, (_, i) => { const r = Math.floor(i / cols), c = i % cols; return { south: south + r * dy, north: south + (r + 1) * dy, west: west + c * dx, east: west + (c + 1) * dx }; });
}
const boxParams = (b: Box): Record<string, string> => ({ leftBottomPointX: b.west.toFixed(6), leftBottomPointY: b.south.toFixed(6), rightTopPointX: b.east.toFixed(6), rightTopPointY: b.north.toFixed(6) });
/** 1168010100108190008: 819-8, and 산 for a mountain lot. */
/** The call that reads the 건축물대장 of a lot at the ministry, filled in: a model without it searched the web eight times. */
export const registerCall = (pnu: string): string => `get({"connector": "datagokr", "path": "/1613000/BldRgstHubService/getBrTitleInfo", "params": {"sigunguCd": "${pnu.slice(0, 5)}", "bjdongCd": "${pnu.slice(5, 10)}", "platGbCd": "${pnu[10] === "2" ? 1 : 0}", "bun": "${pnu.slice(11, 15)}", "ji": "${pnu.slice(15)}", "_type": "json"}})`;
export const lotOf = (pnu: string): string => { const side = Number(pnu.slice(15)); return `${pnu[10] === "2" ? "산 " : ""}${Number(pnu.slice(11, 15))}${side > 0 ? `-${side}` : ""}`; };
const WON = "in 원 (30억 = 3000000000)";
const lowWon = (a: Args, keys: readonly string[]): Envelope | undefined => { const k = keys.find((x) => typeof a[x] === "number" && (a[x] as number) > 0 && (a[x] as number) < 1_000_000); return k === undefined ? undefined : bad(`${k} is ${WON}; ${String(a[k])} is too little to be a price in 원.${` ${String(a[k])}만원 is ${Number(a[k]) * 10_000}.`}`); };
const m2Of = (what: string): InputField => ({ type: "number", description: `${what} in ㎡ (100평 = 330)` });

const TRADES: Record<string, InputField> = {
  region: { type: "string", description: "A 구, 시 or 군, or a 동, 읍, 면 or 리 with it: \"강남구 역삼동\", \"양평군 양평읍\". This or near" },
  near: { type: "string", description: "Around a station, an address or any place on Kakao Map, instead of region (needs the Kakao key), or \"latitude,longitude\"" },
  within_m: { type: "integer", default: 500, max: 3900, description: "With near: how far from it, in metres, at most 3900" },
  kinds: { type: "array", items: { type: "string", enum: Object.keys(KINDS) }, words: KIND_WORDS, default: [], description: "토지, 단독다가구, 건물 (상업업무용, 꼬마빌딩), 공장창고, 상가 (one shop of a building; 밸류맵 has hardly any: datagokr_shop_trades has every one). Left out: all of them" },
  from: { type: "string", description: "First day of sale, YYYY-MM-DD, from 2006 on. Left out: a year ago" },
  to: { type: "string", description: "Last day, YYYY-MM-DD. Left out: today" },
  price_min: { type: "integer", description: `At least, ${WON}` }, price_max: { type: "integer", description: `At most, ${WON}` },
  land_min: m2Of("Land area, at least,"), land_max: m2Of("Land area, at most,"),
  building_min: m2Of("Floor area of the building (연면적), at least,"), building_max: m2Of("The same, at most,"),
  zone: { type: "array", items: { type: "string", enum: Object.keys(ZONES) }, words: ZONE_WORDS, default: [], description: "용도지역: 계획관리, 제2종일반주거, 일반상업, 자연녹지, 준공업 ..." },
  jimok: { type: "array", items: { type: "string", enum: Object.keys(JIMOK) }, words: { 밭: "전", 논: "답", 대지: "대", 산: "임야", 목장용지: "목장" }, default: [], description: "지목: 대, 전 (밭), 답 (논), 임야, 공장, 창고, 잡종지 ..." },
  sort: { type: "string", default: "newest", enum: ["newest", "cheapest", "dearest", "cheapest_land", "dearest_land"], description: "newest, or by price, or by the price of a 평 of land" },
  size: { type: "integer", default: 30, max: 200, description: "How many sales" }, skip: { type: "integer", default: 0, description: "Leave out so many from the front, for the next ones" },
};
async function trades(given: Args, ctx: ConnectorContext): Promise<Envelope> {
  const v = validateInput(TRADES, given); if (!v.ok) return bad(v.errors.join("; "));
  const a = v.value as { region?: string; near?: string; within_m: number; kinds: string[]; from?: string; to?: string; price_min?: number; price_max?: number; land_min?: number; land_max?: number; building_min?: number; building_max?: number; zone: string[]; jimok: string[]; sort: string; size: number; skip: number };
  if ((a.region === undefined) === (a.near === undefined)) return bad("give region (a 구, 군, 동 or 리) or near (a place), one of them.", ['region: "강남구 역삼동"', 'near: "성수역", within_m: 500']);
  const low = lowWon(a as unknown as Args, ["price_min", "price_max"]); if (low) return low;
  const from = dayOfMonth(a.from, false) ?? kst(ctx, -365), to = dayOfMonth(a.to, true) ?? kst(ctx);
  for (const [k, d] of [["from", from], ["to", to]] as const) if (!DAY.test(d)) return bad(`${k} is a day, YYYY-MM-DD; "${d}" is none.`);
  if (from > to) return bad(`from (${from}) is after to (${to}).`);
  if (from.slice(0, 4) < "2006") return bad("밸류맵 has sales from 2006-01-01 on.");
  if (from > kst(ctx)) return bad(`${from} has not come yet.`);
  let where: string, boxes: Box[], names = new Map<string, string>(), inside: (r: Row) => boolean;
  if (a.region !== undefined) {
    const area = await areaNamed(ctx, a.region); if (!isArea(area)) return area;
    boxes = await boxesFor(ctx, area); where = area.name; names = new Map(area.parts.map((d) => [d.code, d.name]));
    const same = JSON.stringify(a.kinds.length > 0 ? a.kinds.map((k) => (k === "상가" ? "상가사무실" : k)) : ["토지", "건물", "공장창고"]), land = a.kinds.length === 0 || a.kinds.includes("토지");
    if (boxes.length > MOST_BOXES) return bad(`${where} is too wide for one call here (${boxes.length} maps of 8 km); disco_sales({"region": "${where}", "kinds": ${same}}) reads the whole of it at once, with lot numbers. Here only one 읍, 면 or 동 of it at a time: ${[...new Set(area.parts.map((d) => d.name.replace(/ .*$/, "")))].join(", ")}.`, [`The whole of it in one call with lot numbers, each lot's newest sale: disco_sales({"region": "${where}", "kinds": ${same}})`, ...(land ? [`Every land sale of the whole district in one call, without lot numbers: datagokr_land_trades({"region": "${where}"})`] : [])]);
    inside = (r) => area.codes.some((c) => String(r.pnu ?? "").startsWith(c));
  } else {
    const said = /^\s*(-?\d+(?:\.\d+)?)\s*,\s*(-?\d+(?:\.\d+)?)\s*$/.exec(a.near!), spot = said ? { name: a.near!, y: Number(said[1]), x: Number(said[2]) } : await mapSpot(ctx, a.near!);
    if (spot === undefined || !(spot.y > 32 && spot.y < 40 && spot.x > 124 && spot.x < 132)) return bad(`no one place "${a.near}" is known${ctx.usable("kakao") ? " to Kakao Map" : "; names need the Kakao key (secret_request(\"kakao\"))"}. Give its address, "latitude,longitude", or region.${await mapOffers(ctx, a.near!)}`);
    const dy = a.within_m / 1000 / LAT_KM, dx = a.within_m / 1000 / LNG_KM;
    boxes = [{ south: spot.y - dy, north: spot.y + dy, west: spot.x - dx, east: spot.x + dx }]; where = `${a.within_m} m around ${spot.name}`;
    inside = (r) => Math.hypot((Number(r.latitude) - spot.y) * LAT_KM, (Number(r.longitude) - spot.x) * LNG_KM) * 1000 <= a.within_m;
  }
  const years: string[] = []; for (let y = Number(from.slice(0, 4)); y <= Number(to.slice(0, 4)); y++) years.push(String(y));
  const some = (x: number | undefined): string | undefined => (x === undefined ? undefined : String(x));
  const params = Object.fromEntries(Object.entries({ areaUnitType: "SQUARE_METER", types: "TRADE", zoomLevel: "17", tradeYears: years.join(","), propertyTypes: a.kinds.map((k) => KINDS[k]).join(",") || undefined, useDistricts: a.zone.map((z) => ZONES[z]).join(",") || undefined, landCategories: a.jimok.map((j) => JIMOK[j]).join(",") || undefined,
    startTradePrice: some(a.price_min), endTradePrice: some(a.price_max), startLandArea: some(a.land_min), endLandArea: some(a.land_max), startBuildingArea: some(a.building_min), endBuildingArea: some(a.building_max) }).filter(([, x]) => x !== undefined)) as Record<string, string>;
  const found = new Map<string, Row>(); let env: Envelope = bad("nothing was asked");
  for (const b of boxes) { env = await read(ctx, "lots/markers", { ...params, ...boxParams(b) }); if (!env.ok) return env; for (const r of rowsOf(env)) if (inside(r)) found.set(`${String(r.targetId)} ${String(r.pnu)}`, r); }
  const all = [...found.values()].filter((r) => String(r.tradeDate) >= from && String(r.tradeDate) <= to);
  // Around a place the lots can lie in several 동, whose names the map does not give.
  if (a.near !== undefined) for (const code of [...new Set(all.map((r) => String(r.pnu).slice(0, 5)))].slice(0, 4)) { const got = await districtsOf(ctx, code); if (Array.isArray(got)) for (const d of got) names.set(d.code, d.name); }
  const by: Record<string, (r: Row) => number | null> = { cheapest: (r) => num(r.price), dearest: (r) => num(r.price), cheapest_land: (r) => num(r.landPricePerSquareMeter), dearest_land: (r) => num(r.landPricePerSquareMeter) };
  const value = by[a.sort], known = value === undefined ? all : all.filter((r) => value(r) !== null && r.priceVisible !== false);
  known.sort((x, y) => (value === undefined ? String(y.tradeDate).localeCompare(String(x.tradeDate)) : (value(x)! - value(y)!) * (a.sort.startsWith("dearest") ? -1 : 1)));
  const { checked, days } = await cancelledSales(ctx, all.map((r) => saleOf(String(r.pnu), label(r.propertyType), r.tradeDate, r.price, r.landArea))), off = new Map(all.map((r, i) => [r, days[i]])), stand = all.filter((r) => off.get(r) === undefined);
  const rows = known.slice(a.skip, a.skip + a.size).map((r) => { const pnu = String(r.pnu); return { date: r.tradeDate, ...(off.get(r) !== undefined ? { cancelled: off.get(r) } : {}), address: `${names.get(pnu.slice(0, 10)) ?? pnu.slice(0, 10)} ${lotOf(pnu)}`, kind: label(r.propertyType), use: r.propertyTitle ?? null, price: r.priceVisible === false ? null : num(r.price), land_m2: num(r.landArea), building_m2: num(r.buildingTotalArea), unit_m2: num(r.partitionArea), per_land_pyeong: perPyeong(r.landPricePerSquareMeter), per_building_pyeong: perPyeong(r.buildingPricePerSquareMeter), ...(num(r.partitionTradeCount) ? { sales_in_building: r.partitionTradeCount } : {}), pnu }; });
  const middle = (xs: Array<number | null>): number | null => { const s = xs.filter((x): x is number => x !== null).sort((x, y) => x - y), m = s.length >> 1; return s.length === 0 ? null : s.length % 2 ? s[m]! : Math.round((s[m - 1]! + s[m]!) / 2); };
  const kinds = [...new Set(all.map((r) => label(r.propertyType)))].map((k) => { const own = stand.filter((r) => label(r.propertyType) === k); return { kind: k, sales: own.length, median_price: middle(own.map((r) => num(r.price))), median_per_land_pyeong: middle(own.map((r) => perPyeong(r.landPricePerSquareMeter))) }; });
  const rest = known.length - a.skip - rows.length;
  return { ...env, params: { ...(a.region !== undefined ? { region: a.region } : { near: a.near, within_m: a.within_m }), from, to }, data: { total: all.length, by_kind: kinds, rows },
    note: [...(a.kinds.includes("상가") ? [shopsElsewhere(ctx, "밸류맵 has hardly any of them (과천시 별양동, 강남구 역삼동 and 부산 부전동 in 2026: none here, 267 with the ministry)", where, from.slice(0, 7).replace("-", ""), to.slice(0, 7).replace("-", ""))] : []), all.length === 0 ? `밸류맵 shows no such sale in ${where} from ${from} to ${to}` : `${all.length} sales in ${where} from ${from} to ${to}; prices in 원, per_land_pyeong the price of a 평 of land`,
      ...(all.length > stand.length ? [`${all.length - stand.length} of them CANCELLED afterwards (해제) by the ministry's list: cancelled has the day, by_kind leaves them out, and they are no price that was paid`] : []), ...(checked ? [] : ["밸류맵 keeps some sales that were cancelled afterwards (해제) without saying so, and the ministry's lists were not read here to mark them (too many months, no data.go.kr key, or no answer)"]),
      ...(rest > 0 ? [`${rest} more: skip: ${a.skip + rows.length}`] : []),
      "each lot is shown once with its newest sale of those years (valuemap_lot has the earlier ones), sales of a share (지분) are left out, and others are missing too, the newest most of all (of 726 land sales of 2026 in three 면 it had 58%, of the last three months 36%; 디스코 69%): so this is no count, its newest is NOT the newest sale there is, and it is no proof that nothing was sold. With lot numbers and more of the new ones: disco_sales. For every sale, without lot numbers: datagokr_land_trades (land), datagokr_home_deals (houses) or datagokr_shop_trades (상가, 사무실, buildings)",
      `a sale is reported within 30 days, so the last month will still grow`].join(". ") };
}

const LOT: Record<string, InputField> = { address: { type: "string", required: true, description: "The lot: \"강남구 역삼동 819-8\", \"양평군 양평읍 대흥리 산 12\", a road address (needs the Kakao key), or the 19 digits of its pnu as valuemap_trades gives it" } };
async function pnuOf(ctx: ConnectorContext, said: string): Promise<string | Envelope> {
  const text = said.trim().replace(/\s+/g, " ").replace(/번지$/, "");
  if (/^\d{19}$/.test(text)) return text;
  const pnu = (code: string, mountain: boolean, main: unknown, side: unknown): string => `${code}${mountain ? 2 : 1}${String(Number(main)).padStart(4, "0")}${String(Number(side || 0)).padStart(4, "0")}`;
  const lot = /^(.*[동리가])\s*(산)?\s*(\d{1,4})(?:-(\d{1,4}))?$/.exec(text);
  if (lot !== null) {
    const area = await areaNamed(ctx, lot[1]!); if (!isArea(area)) return area;
    if (area.parts.length !== 1) return bad(`${lot[1]} stands for ${area.parts.length} places: ${area.parts.slice(0, 8).map((d) => d.name).join(", ")}. Say which.`);
    return pnu(area.parts[0]!.code, lot[2] !== undefined, lot[3], lot[4]);
  }
  const at = (await byKakao(ctx, text))[0];
  if (at !== undefined && Number(at.main_address_no) > 0) return pnu(String(at.b_code), at.mountain_yn === "Y", at.main_address_no, at.sub_address_no);
  return bad(`"${text}" is no address of a lot here. Write its 동 or 리 and its number, or its road address${ctx.usable("kakao") ? "" : " (which needs the Kakao key: secret_request(\"kakao\"))"}.`, ['address: "강남구 역삼동 819-8"', 'address: "양평군 양평읍 대흥리 산 12"']);
}
/** The lists of the ministry go by land, houses and the rest; 밸류맵 names the kinds more finely ("다가구", "숙박"). */
const saleOf = (pnu: string, kind: string | null, date: unknown, price: unknown, land: unknown): Sale => ({ kind: /토지|^땅/.test(kind ?? "") ? "land" : /단독|다가구|주택/.test(kind ?? "") ? "house" : "building", code: pnu.slice(0, 5), date: String(date), won: Math.round((num(price) ?? 0) / 10_000), m2: num(land), ...(pnu.length === 19 ? { lot: lotOf(pnu) } : {}) });
async function lot(given: Args, ctx: ConnectorContext): Promise<Envelope> {
  const v = validateInput(LOT, given); if (!v.ok) return bad(v.errors.join("; "));
  const pnu = await pnuOf(ctx, String(v.value.address)); if (typeof pnu !== "string") return pnu;
  const env = await read(ctx, `properties/lands/${pnu}`, {}); if (!env.ok) return env.status === 404 || env.status === 500 ? { ...env, next_steps: [`The number may not exist: valuemap_trades({"region": "<its 구 and 동>"}) lists lots that were sold.`] } : env;
  const d = isRecord(env.data) ? env.data : {}, land = isRecord(d.land) ? d.land : undefined;
  const page = { page: "0", size: "50", sort: "CURRENT" }, whole = await read(ctx, `properties/trades/${pnu}/histories`, page), units = await read(ctx, `properties/trades/partitions/${pnu}/histories`, page);
  if (land === undefined && rowsOf(whole).length === 0) return bad(`밸류맵 knows no lot ${String(d.address ?? pnu)}.`);
  const plans = land !== undefined && Array.isArray(land.landUsePlans) ? land.landUsePlans.filter(isRecord).map((p) => ({ status: p.conflictStatus, of: p.useDistrictAreas })) : [];
  const buildings = (Array.isArray(d.buildings) ? d.buildings.filter(isRecord) : []).map((b) => ({ name: b.buildingName || null, dong: b.dongName || null, floor_area_m2: num(b.buildingTotalArea), ground_area_m2: num(b.buildingArea), 건폐율: num(b.buildingAreaRate), 용적률: num(b.buildingTotalAreaRate), structure: label(b.structure), use: isRecord(b.purpose) ? b.purpose.labelDetail ?? b.purpose.label ?? null : null, floors: num(b.floorCount), basements: num(b.basementCount), elevators: num(b.elevatorCount), approved: b.usingApprovalDate ?? null }));
  const past = rowsOf(whole), { days } = await cancelledSales(ctx, past.slice(0, 20).map((r) => saleOf(pnu, label(r.propertyTypeDetail), r.tradeDate, r.tradePrice, r.landArea)));
  const failed = [["sales", whole], ["unit_sales", units]].filter(([, e]) => !(e as Envelope).ok).map(([k, e]) => `${k as string} did not come: ${String((e as Envelope).error).slice(0, 160)}`);
  return { ...env, params: { address: v.value.address }, data: { address: d.address ?? null, road_address: d.roadAddress ?? null, pnu,
    land: land === undefined ? null : { area_m2: num(land.landArea), jimok: label(land.landCategory), zone: label(land.useDistrict), use: label(land.useStatus), shape: label(land.figuration), height: label(land.altitude), road: label(land.roadEnvironment), official_price_per_m2: num(land.officialPrice), plans },
    buildings, sales: past.map((r, i) => ({ date: r.tradeDate, ...(days[i] !== undefined ? { cancelled: days[i] } : {}), kind: label(r.propertyTypeDetail), price: num(r.tradePrice), land_m2: num(r.landArea), building_m2: num(r.buildingTotalArea), per_land_pyeong: perPyeong(r.landPricePerSquareMeter), through: label(r.brokerageAgentType) })),
    unit_sales: rowsOf(units).map((r) => ({ date: r.tradeDate, floor: r.partitionFloorName ?? null, area_m2: num(r.partitionArea), price: num(r.tradePrice), per_pyeong: perPyeong(r.partitionPricePerSquareMeter) })) },
  note: ["prices in 원; official_price_per_m2 is the 개별공시지가; sales are of the whole lot, unit_sales of one shop or office of the building (the newest 50 of each)", ...(days.some((x) => x !== undefined) ? ["a sale with cancelled was undone on that day (해제): no price that was paid"] : []), ...(buildings.length === 0 ? [`buildings is empty: 밸류맵 has no building of this lot, which is no proof that none stands on it. The 건축물대장 itself (year, floors): ${registerCall(pnu)}. With no item there either, the register has it under the lot beside it or not at all: tell the user so (정부24 or 세움터 shows it to a person) instead of searching the web for it`] : []), ...failed].join(". ") };
}

/** 매물 go by other names than sales: 상가 and 사무실 are one, 창고 is apart from 공장. */
const POSTED: Readonly<Record<string, string>> = { 토지: "LAND", 단독다가구: "HOUSING", 건물: "BUILDING", 공장창고: "FACTORY,WAREHOUSE", 상가: "COMMERCIAL_BUILDING" };
/** 1.3억, 5천, 1억 5천, 800만 in 원: how a deposit is written among the facts of a 매물. */
export function depositOf(facts: unknown): number | null {
  const said = (Array.isArray(facts) ? facts.filter(isRecord) : []).find((f) => f.title === "보증금"), s = String(said?.content ?? "").replace(/[\s,원]/g, ""), m = /^(?:([\d.]+)억)?(?:([\d.]+)천(?:만)?)?(?:([\d.]+)만)?$/.exec(s);
  return s === "" || m === null ? null : Math.round(Number(m[1] ?? 0) * 1e8 + Number(m[2] ?? 0) * 1e7 + Number(m[3] ?? 0) * 1e4);
}
const DEAL_WORDS = { 매매: "sale", 전세: "jeonse", 월세: "monthly", 임대: "monthly", rent: "monthly" };
const LISTINGS: Record<string, InputField> = {
  region: { type: "string", required: true, description: "One 시·도 (서울), 구, 시 or 군, or a 동 with its 구: \"강남구\", \"성동구 성수동2가\"" },
  trade: { type: "string", default: "sale", enum: ["sale", "jeonse", "monthly"], words: DEAL_WORDS, description: "sale 매매, jeonse 전세, monthly 월세" },
  kinds: { type: "array", items: { type: "string", enum: Object.keys(KINDS) }, words: KIND_WORDS, default: [], description: "토지, 단독다가구, 건물 (whole buildings), 공장창고, 상가 (shops, 사무실 and 오피스텔 by the unit). Left out: all of them" },
  price_min: { type: "integer", description: `For sale: at least, ${WON}` }, price_max: { type: "integer", description: `For sale: at most, ${WON}` },
  land_min: m2Of("Land area, at least,"), land_max: m2Of("Land area, at most,"), building_min: m2Of("연면적, at least,"), building_max: m2Of("연면적, at most,"),
  sort: { type: "string", default: "newest", enum: ["newest", "cheapest", "dearest"], description: "newest (as the site orders them, not strictly by day), or by price" },
  size: { type: "integer", default: 20, max: 50, description: "How many" }, page: { type: "integer", default: 1, description: "1 is the first" },
};
const PROVINCES = list("서울:11 부산:26 대구:27 인천:28 대전:30 울산:31 세종:36 경기:41 강원:51 충북:43 충남:44 전북:52 경북:47 경남:48 제주:50");
async function listings(given: Args, ctx: ConnectorContext): Promise<Envelope> {
  const v = validateInput(LISTINGS, given); if (!v.ok) return bad(v.errors.join("; "));
  const a = v.value as { region: string; trade: string; kinds: string[]; price_min?: number; price_max?: number; land_min?: number; land_max?: number; building_min?: number; building_max?: number; sort: string; size: number; page: number };
  const low = lowWon(a as unknown as Args, ["price_min", "price_max"]); if (low) return low;
  if (a.trade !== "sale" && (a.price_min !== undefined || a.price_max !== undefined)) return bad("price_min and price_max go with trade: \"sale\" here.");
  let several: Area | undefined, code = PROVINCES[a.region.trim().replace(/(?:특별|광역|특별자치)?[시도]$/, "")], where = a.region.trim();
  if (code !== undefined) code = `${code}00000000`;
  else { const area = await areaNamed(ctx, a.region); if (!isArea(area)) return area; code = area.codes[0]!.padEnd(10, "0"); where = area.name; if (area.codes.length > 1) several = area; }
  const some = (x: number | undefined): string | undefined => (x === undefined ? undefined : String(x));
  const params = Object.fromEntries(Object.entries({ areaUnitType: "SQUARE_METER", dealTypes: { sale: "SALES", jeonse: "JEONSE", monthly: "MONTHLY_RENT" }[a.trade], districtCode: code, [a.trade === "sale" ? "propertyTypes" : "leasePropertyTypes"]: a.kinds.map((k) => POSTED[k]).join(",") || undefined, startPrice: some(a.price_min), endPrice: some(a.price_max), startDealLandArea: some(a.land_min), endDealLandArea: some(a.land_max), startDealBuildingArea: some(a.building_min), endDealBuildingArea: some(a.building_max),
    isSearched: "false", isSelectedThreeDepth: "false", page: String(Math.max(1, a.page) - 1), size: String(a.size), sort: { newest: "LATEST", cheapest: "LOW_PRICE", dearest: "HIGH_PRICE" }[a.sort] }).filter(([, x]) => x !== undefined)) as Record<string, string>;
  // The site has no code for 애월읍 or for a 동 of two 가: their 시 or 구 is read, and those of it kept.
  let env: Envelope, total: number | null, found: Row[], cut = false;
  if (several === undefined) { env = await read(ctx, "plus/item-groups", params); if (!env.ok) return env; total = isRecord(env.data) ? num(env.data.count) : null; found = rowsOf(env); }
  else {
    const inOne = several.codes.every((c) => c.length === 10), names = several.parts.map((d) => d.name), all: Row[] = []; env = bad("nothing was asked");
    for (const c of [...new Set(several.codes.map((x) => x.slice(0, 5)))]) { env = await read(ctx, "plus/item-groups", { ...params, districtCode: `${c}00000`, page: "0", size: "100" }); if (!env.ok) return env; const got = rowsOf(env); all.push(...got); if (isRecord(env.data) && (num(env.data.count) ?? 0) > got.length) cut = true; }
    const kept = inOne ? all.filter((r) => names.some((n) => String(r.shortAddress ?? "").endsWith(` ${n}`))) : all, by = a.sort === "cheapest" ? 1 : -1;
    if (a.sort !== "newest") kept.sort((x, y) => by * ((num(x.price) ?? 0) - (num(y.price) ?? 0)));
    total = kept.length; found = kept.slice((Math.max(1, a.page) - 1) * a.size, Math.max(1, a.page) * a.size);
  }
  const rows = found.map((r) => ({ id: r.id, address: r.shortAddress, kind: label(r.propertyType3) ?? label(r.propertyType1), ...(a.trade === "monthly" ? { deposit: depositOf(r.summaryAttributes), rent: num(r.price) } : a.trade === "jeonse" ? { deposit: num(r.price) } : { price: num(r.price) }), land_m2: num(r.dealLandArea), building_m2: num(r.dealBuildingTotalArea), unit_m2: num(r.dealPartitionArea), ...(a.trade === "sale" ? { per_land_pyeong: perPyeong(r.landPricePerSquareMeter), per_building_pyeong: perPyeong(r.buildingPricePerSquareMeter) } : {}), against_market: label(r.marketPriceStatus), facts: (Array.isArray(r.summaryAttributes) ? r.summaryAttributes.filter(isRecord) : []).filter((s) => s.unitConvertible !== true).map((s) => `${String(s.title)} ${String(s.content)}`).join(", "), posted: String(r.createDateTime ?? "").slice(0, 10) || null }));
  const left = total === null ? 0 : total - Math.max(1, a.page) * a.size;
  return { ...env, params: { region: a.region, trade: a.trade }, data: { total, rows }, note: [`${total ?? rows.length} 매물 of ${where} posted at 밸류맵 by agents; prices in 원; against_market is 밸류맵's own judgment`, ...(cut ? ["NOT all: the first 100 of its 시 or 구 were read"] : []), ...(left > 0 ? [`${left} more: page: ${Math.max(1, a.page) + 1}`] : []), "naverland_area_listings (kinds: [\"토지\"], [\"건물\"], [\"공장\"]) has other 매물, usually many more"].join(". ") };
}

const LAND_PRICE: Record<string, InputField> = { region: { type: "string", required: true, description: "One 동 or 리 with its 구 or 군: \"강남구 역삼동\", \"양평군 양평읍 양근리\"" } };
async function landPrice(given: Args, ctx: ConnectorContext): Promise<Envelope> {
  const v = validateInput(LAND_PRICE, given); if (!v.ok) return bad(v.errors.join("; "));
  const area = await areaNamed(ctx, String(v.value.region)); if (!isArea(area)) return area;
  if (area.parts.length !== 1) return bad(`this goes by one 동 or 리; ${area.name} has ${area.parts.length}: ${area.parts.slice(0, 40).map((d) => d.name).join(", ")}.`);
  const env = await read(ctx, `properties/districts/${area.parts[0]!.code}/avm-statistics`, {}); if (!env.ok) return env;
  const d = isRecord(env.data) ? env.data : {}, trend = Array.isArray(d.trends) ? d.trends.filter(isRecord) : [];
  const rows = trend.map((r) => ({ month: r.period, here: perPyeong(r.ubmyundongAveragePrice), 시군구: perPyeong(r.sigunguAveragePrice), 시도: perPyeong(r.sidoAveragePrice), sales: num(r.tradeCount) }));
  return { ...env, params: { region: v.value.region }, data: { place: isRecord(d.district) ? d.district.name : area.name, valued_on: d.valuationDate ?? null, rows }, note: "the average price of land by month, 원 for a 평, of the 동 (here), its 시군구 and its 시·도, as 밸류맵's own model estimates it for all lots; not the mean of the sales. sales: how many there were that month" };
}

export const valuemap: ConnectorModule = {
  tools: {
    trades: { description: "What land, houses, buildings, factories, warehouses and shops were really sold for, with the lot number, by region or around a place: 토지 실거래가, 땅값, 평당 얼마, 건물·꼬마빌딩 실거래, 공장·창고·상가 매매 사례. By 용도지역, 지목, area and price. data: total, by_kind (medians), rows.", input: TRADES, effect: "read", handler: trades },
    lot: { description: "One lot by its address: every sale of it (이 건물 얼마에 팔렸어, 매매 이력), area, 지목, 용도지역, 공시지가, land-use rules (토지이용계획), its buildings, and the sales of single shops in it.", input: LOT, effect: "read", handler: lot },
    listings: { description: "Land, buildings, houses, factories and shops for sale or to let now at 밸류맵 (매물), with the price of a 평 and whether it is above the market.", input: LISTINGS, effect: "read", handler: listings },
    land_price: { description: "The average price of land in a 동 or 리 by month, beside its 구 and 시·도 (땅값 추이).", input: LAND_PRICE, effect: "read", handler: landPrice },
  },
};
