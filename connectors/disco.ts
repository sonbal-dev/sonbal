// disco: what 디스코 (disco.re) has and the ministry's key may not: sales of 빌라 (연립, 다세대) of a whole 동 with their lot
// numbers, beside houses, officetels, land and buildings. No public API; these are the addresses of its own map. Its
// answers carry notes on registers and owners (cert_*): left out here.
import { validateInput } from "../src/connectors/input.js";
import type { ConnectorContext, ConnectorModule } from "../src/connectors/api.js";
import { mapOffers, mapSpot } from "../src/connectors/map-spot.js";
import type { InputField } from "../src/connectors/schema.js";
import type { Envelope } from "../src/core/types.js";
import { isRecord } from "../src/core/util.js";
import { cancelledSales, type Fact, type Sale } from "./ministry-deals.js";
import { areaNamed, boxesFor, districtsOf, isArea, lotOf, type Box, shopsElsewhere } from "./valuemap.js";

type Row = Record<string, unknown>;
type Args = Record<string, unknown>;
const PYEONG = 3.305785, LAT_KM = 111, LNG_KM = 88;
/**
 * The most lots one map gives (its `h`; 10000 gives 3000 too), without a word when there are more: a map as full as this
 * is cut in four. Its size has no limit: 양평군 in one map had every 공장창고 its four quarters had (2026-12-31).
 */
const FULL = 3000, MOST_CALLS = 14;
const bad = (error: string, next?: string[]): Envelope => ({ ok: false, cause: "bad_request", error, ...(next ? { next_steps: next } : {}) }) as Envelope;
const num = (x: unknown): number | null => { const n = typeof x === "string" && x.trim() !== "" ? Number(x) : x; return typeof n === "number" && Number.isFinite(n) && n > 0 ? n : null; };
const won = (x: unknown): number | null => { const n = num(x); return n === null ? null : n * 10_000; };
const thisYear = (ctx: ConnectorContext): number => new Date(ctx.now() + 9 * 3_600_000).getUTCFullYear();

/** The numbers of the site's own list (realty_types): 0 단독, 10 다가구, 3 아파트, 6 주상복합 are numbers of their own, and 0 alone leaves every 다가구 out. */
const KINDS: Readonly<Record<string, string>> = { 단독다가구: "0,10", 토지: "1", 빌라: "2", 아파트: "3,6", 오피스텔: "4", 건물: "5", 상가사무실: "7", 공장창고: "8", 숙박: "12", 단독: "0", 다가구: "10", 주상복합: "6" };
/** What one number is called in an answer: 단독 and 다가구 apart, though 단독다가구 asks for both. */
const NAMES: Readonly<Record<string, string>> = Object.fromEntries(Object.entries(KINDS).filter(([, n]) => !n.includes(",")).map(([k, n]) => [n, k]).concat([["3", "아파트"]]));
const KIND_WORDS = { 연립: "빌라", 다세대: "빌라", 연립다세대: "빌라", villa: "빌라", 단독주택: "단독", 다가구주택: "다가구", 주택: "단독다가구", house: "단독다가구", 땅: "토지", land: "토지", apartment: "아파트", officetel: "오피스텔", 빌딩: "건물", 꼬마빌딩: "건물", 상업용건물: "건물", building: "건물", 상가: "상가사무실", 사무실: "상가사무실", 공장: "공장창고", 창고: "공장창고", 모텔: "숙박", 숙박시설: "숙박" };
const WON = "in 원 (3억 = 300000000)";

const SALES: Record<string, InputField> = {
  region: { type: "string", description: "A 동, 읍, 면 or 리 with its 구 or 군 (\"마포구 망원동\"), or a whole 구, 시 or 군 (\"양평군\"). This or near" },
  near: { type: "string", description: "Around a station, an address or any place on Kakao Map, instead of region (needs the Kakao key), or \"latitude,longitude\"" },
  within_m: { type: "integer", default: 500, max: 2000, description: "With near: how far from it, in metres, at most 2000" },
  kinds: { type: "array", items: { type: "string", enum: Object.keys(KINDS) }, words: KIND_WORDS, default: ["빌라"], description: "빌라 (연립, 다세대), 단독다가구 (both; or 단독, 다가구 alone), 오피스텔, 토지, 건물, 상가사무실, 공장창고, 숙박, 아파트 (주상복합 too; or 주상복합 alone)" },
  from_year: { type: "integer", description: "Newest sale in this year or later, from 2006. Left out: last year" },
  to_year: { type: "integer", description: "Left out: this year" },
  price_min: { type: "integer", description: `At least, ${WON}` }, price_max: { type: "integer", description: `At most, ${WON}` },
  area_min: { type: "number", description: "전용면적 in ㎡, at least (land: its area)" }, area_max: { type: "number", description: "The same, at most" },
  jimok: { type: "array", items: { type: "string" }, words: { 밭: "전", 논: "답", 대지: "대", 산: "임야" }, default: [], description: "토지 only: the 지목 to keep, by the ministry's record: 대 (대지), 전 (밭), 답 (논), 임야, 도로, 잡종지, 과수원... Left out: all" },
  sort: { type: "string", default: "newest", enum: ["newest", "cheapest", "dearest", "cheapest_pyeong", "dearest_pyeong"], description: "newest, or by price, or by the price of a 평 of 전용면적" },
  size: { type: "integer", default: 30, max: 200, description: "How many sales" }, skip: { type: "integer", default: 0, description: "Leave out so many from the front, for the next ones" },
};
async function sales(given: Args, ctx: ConnectorContext): Promise<Envelope> {
  const v = validateInput(SALES, given); if (!v.ok) return bad(v.errors.join("; "));
  const a = v.value as { region?: string; near?: string; within_m: number; kinds: string[]; from_year?: number; to_year?: number; price_min?: number; price_max?: number; area_min?: number; area_max?: number; jimok: string[]; sort: string; size: number; skip: number };
  if ((a.region === undefined) === (a.near === undefined)) return bad("give region (a 동 with its 구) or near (a place), one of them.", ['region: "마포구 망원동"', 'near: "망원역", within_m: 500']);
  for (const k of ["price_min", "price_max"] as const) if (a[k] !== undefined && a[k]! > 0 && a[k]! < 1_000_000) return bad(`${k} is ${WON}; ${a[k]} is too little to be a price in 원. ${a[k]}만원 is ${a[k]! * 10_000}.`);
  const now = thisYear(ctx), from = a.from_year ?? now - 1, to = a.to_year ?? now;
  if (from < 2006 || from > to || from > now) return bad(`from_year is 2006 to ${now} and not after to_year; "${from}" to "${to}" is not.`);
  let boxes: Box[], where: string, inside: (r: Row) => boolean; const names = new Map<string, string>();
  if (a.region !== undefined) {
    const area = await areaNamed(ctx, a.region); if (!isArea(area)) return area;
    const each = await boxesFor(ctx, area); where = area.name; for (const d of area.parts) names.set(d.code, d.name);
    boxes = [{ south: Math.min(...each.map((b) => b.south)), north: Math.max(...each.map((b) => b.north)), west: Math.min(...each.map((b) => b.west)), east: Math.max(...each.map((b) => b.east)) }];
    inside = (r) => area.codes.some((c) => String(r.pnu ?? "").startsWith(c));
  } else {
    const said = /^\s*(\d+(?:\.\d+)?)\s*,\s*(\d+(?:\.\d+)?)\s*$/.exec(a.near!), spot = said ? { name: a.near!, y: Number(said[1]), x: Number(said[2]) } : await mapSpot(ctx, a.near!);
    if (spot === undefined || !(spot.y > 32 && spot.y < 40 && spot.x > 124 && spot.x < 132)) return bad(`no one place "${a.near}" is known${ctx.usable("kakao") ? " to Kakao Map" : "; names need the Kakao key (secret_request(\"kakao\"))"}. Give its address, "latitude,longitude", or region.${await mapOffers(ctx, a.near!)}`);
    const dy = a.within_m / 1000 / LAT_KM, dx = a.within_m / 1000 / LNG_KM;
    boxes = [{ south: spot.y - dy, north: spot.y + dy, west: spot.x - dx, east: spot.x + dx }]; where = `${a.within_m} m around ${spot.name}`;
    inside = (r) => Math.hypot((Number(r.lat) - spot.y) * LAT_KM, (Number(r.lng) - spot.x) * LNG_KM) * 1000 <= a.within_m;
  }
  const found = new Map<string, Row>(), queue = [...boxes]; let env: Envelope = bad("nothing was asked"), calls = 0, cut = false;
  while (queue.length > 0) {
    const b = queue.shift()!;
    if (calls >= MOST_CALLS) { cut = true; break; }
    calls++;
    env = await ctx.get("disco", "/home/hello/", { params: { a: b.south.toFixed(6), b: b.west.toFixed(6), c: b.north.toFixed(6), d: b.east.toFixed(6), clat: ((b.south + b.north) / 2).toFixed(6), clng: ((b.west + b.east) / 2).toFixed(6), mlv: "3", mt: "0", at: "1", ct: "1", st: "1", h: String(FULL), i: a.kinds.map((k) => KINDS[k]).join(","), j: "1", k: String(from), l: String(to),
      m: String(Math.max(1, Math.round((a.price_min ?? 0) / 10_000))), n: a.price_max === undefined ? "99999999999" : String(Math.round(a.price_max / 10_000)), o: "0", p: "0", q: "0", current: "0", sale_first: "false" } });
    if (!env.ok) return env;
    const list = Array.isArray(env.data) ? env.data.filter(isRecord) : [];
    for (const r of list) if (num(r.p) !== null && inside(r)) found.set(String(r.pnu), r);
    if (list.length >= FULL && b.north - b.south > 0.0015) { const y = (b.south + b.north) / 2, x = (b.west + b.east) / 2; queue.push({ ...b, north: y, east: x }, { ...b, north: y, west: x }, { ...b, south: y, east: x }, { ...b, south: y, west: x }); }
  }
  const area = (r: Row): number | null => (String(r.t) === "1" ? num(r.la) ?? num(r.ea) : num(r.ea) ?? num(r.sa)), per = (r: Row): number | null => { const m = area(r); return m === null ? null : Math.round((Number(r.p) * 10_000) / (m / PYEONG)); };
  // 단독 and 다가구 are compared by their land: 망원동 34,850,000 a 평 of the building is 43,440,000 a 평 of the plot.
  const isHouse = (r: Row): boolean => ["0", "10"].includes(String(r.t)), plot = (r: Row): number | null => { const m = isHouse(r) ? num(r.la) : null; return m === null || m <= 0 ? null : Math.round((Number(r.p) * 10_000) / (m / PYEONG)); };
  // The day the site gives (lur) can be of another sale of that building in the same month than the price: only the month is of both.
  const day = (r: Row): string => { const y = String(r.y ?? ""); return `${y.slice(0, 4)}-${y.slice(4, 6)}`; };
  let all = [...found.values()].filter((r) => (a.area_min === undefined || (area(r) ?? 0) >= a.area_min) && (a.area_max === undefined || (area(r) ?? Infinity) <= a.area_max));
  const KIND: Record<string, Sale["kind"]> = { 토지: "land", 단독: "house", 다가구: "house", 건물: "building", 상가사무실: "building", 숙박: "building", 공장창고: "factory", 빌라: "villa", 오피스텔: "officetel", 아파트: "apt", 주상복합: "apt" }, home = new Set(["2", "3", "4", "6"]);
  const held = (l: Row[]): Array<[Row, Sale]> => l.flatMap((r): Array<[Row, Sale]> => { const kind = KIND[NAMES[String(r.t)] ?? ""]; return kind === undefined ? [] : [[r, { kind, code: String(r.pnu).slice(0, 5), date: day(r), won: Number(r.p), m2: num(home.has(String(r.t)) ? r.ea : r.la), lot: lotOf(String(r.pnu)), ...(names.get(String(r.pnu).slice(0, 10)) !== undefined ? { dong: names.get(String(r.pnu).slice(0, 10))! } : {}) }]]; });
  let asked = held(all), told = await cancelledSales(ctx, asked.map(([, s]) => s)); const every = told.checked, off = new Map<Row, string | undefined>(), facts = new Map<Row, Fact | undefined>();
  const note = (): void => asked.forEach(([r], i) => { off.set(r, told.days[i]); facts.set(r, told.facts[i]); }); note();
  if (a.jimok.length > 0) {
    if (!every) return bad("지목 is the ministry's and its lists could not be read for all of these sales (too many months, or no data.go.kr key): take fewer years, or leave jimok out.");
    const before = all.length; all = all.filter((r) => a.jimok.includes(facts.get(r)?.jimok ?? "")); if (all.length === 0) return { ...env, data: { total: 0, by_kind: [], rows: [] }, note: `none of the ${before} lots of ${where} is of the 지목 ${a.jimok.join(", ")}; there are: ${[...new Set([...facts.values()].map((f) => f?.jimok).filter(Boolean))].join(", ")}` };
  }
  if (a.near !== undefined) for (const code of [...new Set(all.map((r) => String(r.pnu).slice(0, 5)))].slice(0, 4)) { const got = await districtsOf(ctx, code); if (Array.isArray(got)) for (const d of got) names.set(d.code, d.name); }
  const value: Record<string, (r: Row) => number | null> = { cheapest: (r) => Number(r.p), dearest: (r) => Number(r.p), cheapest_pyeong: per, dearest_pyeong: per }, by = value[a.sort], known = by === undefined ? all : all.filter((r) => by(r) !== null);
  known.sort((x, y) => (by === undefined ? day(y).localeCompare(day(x)) : (by(x)! - by(y)!) * (a.sort.startsWith("dearest") ? -1 : 1)));
  const page = known.slice(a.skip, a.skip + a.size);
  if (!every) { asked = held(page); told = await cancelledSales(ctx, asked.map(([, s]) => s)); note(); }   // too many months for all: those shown at least
  const gone = all.filter((r) => off.get(r) !== undefined).length;
  const rows = page.map((r) => { const pnu = String(r.pnu), land = String(r.t) === "1", f = facts.get(r); return { month: day(r), ...(f?.day !== undefined ? { date: f.day } : {}), ...(off.get(r) !== undefined ? { cancelled: off.get(r) } : {}), address: `${names.get(pnu.slice(0, 10)) ?? pnu.slice(0, 10)} ${lotOf(pnu)}`, ...(f?.name !== undefined ? { name: f.name } : {}), kind: NAMES[String(r.t)] ?? null, price: won(r.p), ...(land ? {} : { area_m2: num(r.ea), supply_m2: num(r.sa) }), lot_m2: num(r.la), per_pyeong: per(r), ...(plot(r) === null ? {} : { per_land_pyeong: plot(r) }), ...(f?.jimok !== undefined ? { jimok: f.jimok } : {}), ...(f?.zone !== undefined ? { zone: f.zone } : {}), ...(f?.use !== undefined ? { use: f.use } : {}), ...(f?.direct !== undefined ? { direct: f.direct } : {}), ...(f?.share === true ? { share: true } : {}), pnu }; });
  const middle = (xs: number[]): number | null => { const s = [...xs].sort((x, y) => x - y), m = s.length >> 1; return s.length === 0 ? null : s.length % 2 ? s[m]! : Math.round((s[m - 1]! + s[m]!) / 2); };
  const kinds = [...new Set(all.map((r) => NAMES[String(r.t)] ?? String(r.t)))].map((kind) => { const own = all.filter((r) => (NAMES[String(r.t)] ?? String(r.t)) === kind && off.get(r) === undefined); return { kind, lots: own.length, median_price: middle(own.map((r) => Number(r.p) * 10_000)), median_per_pyeong: middle(own.map(per).filter((n): n is number => n !== null)), ...(own.some(isHouse) ? { median_per_land_pyeong: middle(own.map(plot).filter((n): n is number => n !== null)) } : {}) }; });
  const rest = known.length - a.skip - rows.length;
  return { ...env, params: { ...(a.region !== undefined ? { region: a.region } : { near: a.near, within_m: a.within_m }), kinds: a.kinds, from_year: from, to_year: to }, data: { total: all.length, by_kind: kinds, rows },
    note: [...(a.kinds.includes("상가사무실") ? [shopsElsewhere(ctx, "디스코's map has ONE of a whole building, often an old one (과천시 별양동 in 2026: 2 here, 63 with the ministry)", where, `${from}01`, `${to}12`)] : []), all.length === 0 ? `디스코 shows no such sale in ${where}, ${from} to ${to}` : `${all.length} lots of ${where} whose newest contract is a 매매 of ${from} to ${to}; prices in 원, per_pyeong for a 평 of 전용면적 (land: of the lot)${all.some(isHouse) ? "; for 단독 and 다가구 area_m2 is the floor area of the whole house (연면적) and per_land_pyeong the price for a 평 of its plot (대지), which is what such houses are compared by" : ""}`,
      ...(gone > 0 ? [`${gone} of ${every ? "them" : "those shown"} CANCELLED afterwards (해제) by the ministry's list: cancelled has the day, by_kind leaves them out, and they are no price that was paid`] : []), ...(told.checked ? [] : ["디스코 keeps sales that were cancelled afterwards (해제) without saying so, and the ministry's lists could not be read here to mark them"]),
      ...([...facts.values()].some((f) => f !== undefined) ? ["date, name, jimok (지목), zone (용도지역), use and direct (직거래, often between relatives) and share (지분, a part of the lot) are the ministry's for the contract of that month, price and size, so no other call is needed for them"] : []),
      ...(rest > 0 ? [`${rest} more: skip: ${a.skip + rows.length}`] : []), ...(cut ? [`NOT all of them: ${where} holds more than one call reads. Take fewer years or kinds, or one 동, 읍 or 면 of it; every contract of a whole 구, 시 or 군 is with the ministry's: datagokr_apt_trades, datagokr_land_trades, datagokr_home_deals, datagokr_shop_trades`] : []),
      "each lot or building is there once, with one sale of its newest month: other sales in it are not, and one let since (전세, 월세) is missing. So this is no count of the sales (of 726 land sales of 2026 in three 면 it had 69%), and a newer one can be missing: datagokr_apt_trades (아파트, 주상복합), datagokr_land_trades, datagokr_home_deals and datagokr_shop_trades have every one, most without lot numbers; disco_recent has the newest contracts of a 동 one by one"].join(". ") };
}

/** Lists of the newest thirty read in one call: the site takes one in 2 s. */
const MOST_RECENT = 14;
const RECENT: Record<string, InputField> = {
  region: { type: "string", required: true, description: "One 동 or 리 with its 구 or 군 (\"마포구 망원동\", \"양평군 양평읍 양근리\"), or a 읍 or 면 of a few 리 (\"양평군 서종면\")" },
  kinds: { type: "array", items: { type: "string", enum: Object.keys(KINDS) }, words: KIND_WORDS, default: ["빌라"], description: "빌라, 단독다가구 (both; or 단독, 다가구 alone), 오피스텔, 토지, 건물, 상가사무실, 공장창고, 숙박, 아파트 (주상복합 too; or 주상복합 alone)" },
  trade: { type: "string", default: "all", enum: ["all", "sale", "jeonse", "monthly"], words: { 매매: "sale", 전세: "jeonse", 월세: "monthly", 전체: "all" }, description: "sale 매매, jeonse 전세, monthly 월세, or all" },
};
async function recent(given: Args, ctx: ConnectorContext): Promise<Envelope> {
  const v = validateInput(RECENT, given); if (!v.ok) return bad(v.errors.join("; "));
  const a = v.value as { region: string; kinds: string[]; trade: string }, area = await areaNamed(ctx, a.region); if (!isArea(area)) return area;
  if (area.parts.length * a.kinds.length > MOST_RECENT) return bad(`one call reads ${MOST_RECENT} lists, one for each kind in each 동 or 리; ${area.name} has ${area.parts.length} of them: ${area.parts.slice(0, 40).map((d) => d.name).join(", ")}.`, [`the whole of it, each lot with its newest sale: disco_sales({"region": "${area.name}", "kinds": ${JSON.stringify(a.kinds)}})`]);
  const deal = { "1": "sale", "2": "jeonse", "3": "monthly" } as Record<string, string>, all: Row[] = []; let env: Envelope = bad("nothing was asked"), full = false;
  // Each kind has its own newest thirty: asked together the many crowd out the few.
  const words = area.name.split(" "), addressOf = (part: string): string => (area.parts.length === 1 ? area.name : `${(part.startsWith(`${words.at(-1)!} `) ? words.slice(0, -1) : words).join(" ")} ${part}`);
  for (const part of area.parts) for (const k of a.kinds) {
    env = await ctx.get("disco", "/detail/get_recent_real_price/", { params: { code: part.code, address: addressOf(part.name), type: KINDS[k]!, limit: "30", offset: "0" } });
    if (!env.ok) return env;
    const list = isRecord(env.data) && Array.isArray(env.data.data) ? env.data.data.filter(isRecord) : [];
    if (list.length >= 30) full = true;
    all.push(...list);
  }
  const fits = all.filter((r) => a.trade === "all" || deal[String(r.gbn)] === a.trade).sort((x, y) => String(y.full_date).localeCompare(String(x.full_date)));
  const rows = fits.map((r) => ({ date: r.full_date, address: String(r.address ?? "").trim(), name: /\*\*$/.test(String(r.name ?? "")) ? null : String(r.name ?? "").trim() || null, kind: NAMES[String(r.type)] ?? null, trade: deal[String(r.gbn)] ?? null, ...(String(r.gbn) === "1" ? { price: won(r.price), through: r.deal_type ?? null } : { deposit: won(r.deposit) ?? 0, ...(String(r.gbn) === "3" ? { rent: won(r.monthly) } : {}) }), floor: r.floor ?? null, pnu: r.pnu }));
  return { ...env, params: { region: a.region, kinds: a.kinds, trade: a.trade }, data: { rows }, note: [`the newest contracts of ${area.name} at 디스코, amounts in 원`, ...(full ? ["it gives the newest 30 of each kind in each 동 or 리 and no earlier ones: for more sales disco_sales, for lets datagokr_home_deals (kind: \"rent\")"] : []), ...(a.kinds.some((k) => k === "단독다가구" || k === "다가구") ? ["디스코 gives 단독 here and never a 다가구: disco_sales({kinds: [\"단독다가구\"]}) or datagokr_home_deals({home: \"house\"}) has both"] : []), ...(a.kinds.some((k) => k === "아파트" || k === "주상복합") ? ["주상복합 are missing here; disco_sales has them"] : []), "sizes are not given here; disco_sales has them"].join(". ") };
}

export const disco: ConnectorModule = {
  tools: {
    sales: { description: "What 빌라 (연립, 다세대) were sold for in a 동, a whole 구, 시 or 군, or around a place, each lot with its address, size and price: 빌라 매매 시세, 빌라 실거래가, 투룸 빌라 얼마에 팔렸어. Also 다가구, 단독, 주상복합 (the ministry's lists do not mark it), 오피스텔, 토지, 건물. 상가 and 사무실 units: datagokr_shop_trades (here one sale of a whole building). By year, price and size.", input: SALES, effect: "read", handler: sales },
    recent: { description: "The newest 매매, 전세 and 월세 contracts of a 동, one by one with address, building name and floor: \"망원동 빌라 최근 거래\", \"역삼동 오피스텔 방금 거래된 거\".", input: RECENT, effect: "read", handler: recent },
  },
};
