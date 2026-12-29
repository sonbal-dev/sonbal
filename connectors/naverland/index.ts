// 네이버페이 부동산 (fin.land.naver.com): every tool is sent from a tab of the user's own Chrome on the site (the
// connector's session block; design 2026-12-18-naverland), so the user's Naver sign-in and cookies apply. The site's
// pages read /front-api/v1/...; the shapes below were confirmed in a signed-in Chrome on 2026-12-18/19. Answers are
// {isSuccess, detailCode, message, result}; tools return `result`. A 매물's own page has no JSON address: its data is
// in the page's React Query state (self.__next_f), read from there.
import { areasNote, askedSize, bySpokenSize, exactAreas, sizeNote, type SizeType } from "../../src/connectors/korean-sizes.js";
import type { ConnectorContext, ConnectorModule } from "../../src/connectors/api.js";
import { validateInput } from "../../src/connectors/input.js";
import type { InputField } from "../../src/connectors/schema.js";
import type { Envelope } from "../../src/core/types.js";
import { isRecord } from "../../src/core/util.js";
import { withAmounts, wonInWords } from "../../src/core/amounts.js";

const API = "/front-api/v1";
const TRADE = ["A1", "B1", "B2", "B3"];
const CP = ["kab", "kbstar", "neonet"];
const TRADE_WORDS = { 매매: "A1", 전세: "B1", 월세: "B2", 단기임대: "B3", 단기: "B3" };
/** The site's own numbers (its script's table): E01 was taken for 토지 here once and found 숙박. */
/** Codes of the site's own filters (its JS, 2026-12-29), each seen to take effect. */
const FLOOR_WORDS = { "1층": "FLF01", 저층: "FLF02", 중층: "FLF03", 고층: "FLF04", 탑층: "FLF05", 지하층: "FLF06" };
const DIRECTION_WORDS = { 남향: "SS", 남동향: "ES", 남서향: "WS", 동향: "EE", 서향: "WW", 북향: "NN", 북동향: "EN", 북서향: "WN" };
const KIND_WORDS = {
  아파트: "A01", 오피스텔: "A02", 재건축: "A04", 도시형생활주택: "A07", 분양권: "B01", 아파트분양권: "B01", 오피스텔분양권: "B02",
  원룸: "C01", 투룸: "C01", 빌라: "C02", "빌라/연립": "C02", 연립: "C02", 다세대: "C02", 단독: "C03", 단독주택: "C03", 다가구: "C03", "단독·다가구": "C03", "단독/다가구": "C03", 전원주택: "C04", 한옥: "C06",
  사무실: "D01", 오피스: "D01", 상가: "D02", 건물: "D03", 빌딩: "D03", 상가건물: "D04", 상가주택: "D05",
  숙박: "E01", 펜션: "E01", 공장: "E02", 창고: "E02", 토지: "E03", 땅: "E03", 임야: "E03", 지식산업센터: "E04", 재개발: "F01", 고시원: "G01",
};
const KINDS = [...new Set([...Object.values(KIND_WORDS), "A05", "A06", "Z00"])];
/** 빌라 as the site's map asks for it: 연립, 다세대 and 도시형 that stand as complexes have numbers of their own, near half of them all. */
const VILLA = ["C02", "A05", "A06", "A07"];
const SORT = {
  type: "string", default: "RANKING_DESC", enum: ["RANKING_DESC", "DATE_DESC", "PRICE_ASC", "PRICE_DESC", "SPACE_DESC"], description: "RANKING_DESC the site's own, DATE_DESC newest, PRICE_ASC cheapest, PRICE_DESC dearest, SPACE_DESC largest",
  words: { 최신순: "DATE_DESC", newest: "DATE_DESC", latest: "DATE_DESC", 낮은가격순: "PRICE_ASC", cheapest: "PRICE_ASC", 높은가격순: "PRICE_DESC", 면적순: "SPACE_DESC" },
} as const;
/** The site's days are Korea's: at 8 in the morning there, UTC still has the day before. */
const korea = (years = 0): string => { const d = new Date(Date.now() + 9 * 3600_000); d.setUTCFullYear(d.getUTCFullYear() + years); return d.toISOString().slice(0, 10); };
const today = (): string => korea();
const yearAgo = (): string => korea(-1);

type Q = Array<[string, string]>;

/** GET or POST one front-api address from the site's tab and unwrap `result`. */
async function call(ctx: ConnectorContext, path: string, o: { query?: Q; body?: unknown } = {}): Promise<Envelope> {
  const env = await ctx.siteFetch(o.body !== undefined
    ? { method: "POST", path: API + path, query: o.query, headers: { "content-type": "application/json" }, body: JSON.stringify(o.body) }
    : { method: "GET", path: API + path, query: o.query });
  if (!env.ok) return env;
  const d = env.data;
  if (isRecord(d) && d.isSuccess === true && "result" in d) return { ...env, data: d.result };
  if (isRecord(d) && "result" in d && d.isSuccess === undefined) return { ...env, data: d.result };
  if (isRecord(d) && d.isSuccess === true) return { ...bad([`네이버 부동산 has nothing under ${JSON.stringify(o.body ?? Object.fromEntries(o.query ?? [])).slice(0, 200)}: check the number (naverland_search finds a complex's complexNumber)`]), ...(env.endpoint !== undefined ? { endpoint: env.endpoint } : {}) };
  return { ...env, ok: false, cause: "upstream_error", error: `네이버 부동산 answered without a result${isRecord(d) && d.detailCode !== undefined ? ` (${String(d.detailCode)})` : ""}; the site may have changed.` };
}

function bad(errors: string[]): Envelope { return { ok: false, cause: "bad_request", error: errors.join("; ") }; }

/** The complex's realEstateType (A01, A04...), which the price addresses need; from mapComplexSummaryInfo. */
async function complexType(ctx: ConnectorContext, complex: number): Promise<string | Envelope> {
  const env = await call(ctx, "/complex/mapComplexSummaryInfo", { query: [["complexNumber", String(complex)]] });
  if (!env.ok) return env;
  const t = isRecord(env.data) && isRecord(env.data.complexInfo) ? env.data.complexInfo.type : undefined;
  return typeof t === "string" ? t : { ...env, ok: false, cause: "upstream_error", error: "naverland: the complex summary has no complexInfo.type; pass type." };
}

const typesOf = (list: Array<Record<string, unknown>>): SizeType[] => list.map((p) => ({ id: p.number, name: String(p.name ?? ""), exclusive: Number(p.exclusiveArea), households: Number(p.householdCount) || 0 }));

/** The complex's types when `n` is a size and not one of them; undefined when it is one (or they cannot be read). */
async function sizeOf(ctx: ConnectorContext, complex: number, n: number): Promise<SizeType[] | Envelope | undefined> {
  const env = await call(ctx, "/complex/pyeongList", { query: [["complexNumber", String(complex)]] });
  if (!env.ok) return env;   // "no trades" would be said of a question that was not answered
  if (!Array.isArray(env.data) || env.data.length === 0) return undefined;
  const asked = askedSize(typesOf(env.data as Array<Record<string, unknown>>), n, "pyeong");
  return asked.kind === "type" ? undefined : asked.kind === "size" ? asked.types : bad([asked.error]);
}
/** From this number on, one given for a size may be a type's number by chance: a large complex has a type no. 59 and flats of 전용 59㎡. */
const SIZES_FROM = 30;
async function mixedUp(ctx: ConnectorContext, complex: number, n: number): Promise<string | undefined> {
  if (n < SIZES_FROM) return undefined;
  const env = await call(ctx, "/complex/pyeongList", { query: [["complexNumber", String(complex)]] });
  const types = env.ok && Array.isArray(env.data) ? typesOf(env.data as Array<Record<string, unknown>>) : [];
  const own = types.find((t) => Number(t.id) === n), size = types.filter((t) => Math.floor(t.exclusive) === n && t !== own);
  if (own === undefined || size.length === 0 || Math.floor(own.exclusive) === n) return undefined;
  return `${n} was taken as the type of that number: ${own.name}, 전용 ${own.exclusive}㎡. If the size 전용 ${n}㎡ was meant, call again with pyeong ${size.sort((a, b) => b.households - a.households).map((t) => `${String(t.id)} (${t.name})`).join(", ")}`;
}
const noted = (env: Envelope, note: string | undefined): Envelope => (note === undefined || !env.ok ? env : { ...env, note: [env.note, note].filter(Boolean).join("; ") });
const nothing = (env: Envelope): boolean => env.ok && Array.isArray(env.data) && env.data.length === 0;

/** An answer for one type; when it has none and the number is a size, that size's type with the most households. */
async function forSize(ctx: ConnectorContext, a: { complex: number; pyeong: number }, ask: (pyeong: number) => Promise<Envelope>): Promise<Envelope> {
  const env = await ask(a.pyeong);
  if (!nothing(env)) return env.ok ? noted(env, await mixedUp(ctx, a.complex, a.pyeong)) : env;
  const types = await sizeOf(ctx, a.complex, a.pyeong);
  if (types === undefined || isEnv(types)) return types ?? env;
  const again = await ask(Number(types[0]!.id));
  return again.ok ? { ...again, note: sizeNote(a.pyeong, "pyeong", types.slice(0, 1), types) } : again;
}

const COMPLEX = { type: "integer", required: true, description: "complexNumber (from naverland_search)" } as const;
const PYEONG = { type: "integer", required: true, description: "A size people say, its exclusive area (84 = 전용 84㎡), or one type's number from naverland_complex (pyeongs[].number)" } as const;
const TYPE = { type: "string", description: "realEstateType of the complex (A01 아파트, A04 재건축, A02 오피스텔...); omitted: read from the complex" } as const;

const MONEY: Record<string, InputField> = {
    price_min: { type: "integer", description: "매매가 in 원, at least" }, price_max: { type: "integer", description: "매매가 in 원, at most (15억 = 1500000000)" },
    deposit_min: { type: "integer", description: "보증금 (전세금 too) in 원, at least" }, deposit_max: { type: "integer", description: "보증금 (전세금 too) in 원, at most (1천만 = 10000000)" },
    rent_min: { type: "integer", description: "월세 in 원, at least" }, rent_max: { type: "integer", description: "월세 in 원, at most (100만 = 1000000)" },
};
const INPUTS: Record<string, Record<string, InputField>> = {
  search: {
    keyword: { type: "string", required: true, description: "단지명, 지역명, 역명..." },
    kind: { type: "string", default: "complexes", enum: ["complexes", "legalDivisions", "subwayStations", "elementarySchool", "redevelopmentAreas", "presales"], description: "What to search" },
    page: { type: "integer", default: 0, description: "Page, from 0" },
  },
  complex: { complex: COMPLEX, floor_plans: { type: "boolean", default: false, description: "true: the addresses of every type's floor plan pictures as well" } },
  listing_stats: { complex: COMPLEX },
  listings: {
    complex: COMPLEX,
    trade: { type: "array", items: { type: "string", enum: TRADE }, words: TRADE_WORDS, default: [], description: "A1 매매, B1 전세, B2 월세, B3 단기임대; empty: all" },
    pyeong: { type: "array", items: { type: "integer" }, default: [], description: "Sizes people say (84 = 전용 84㎡) or 평형 numbers; empty: all" },
    dong: { type: "array", items: { type: ["string", "integer"] }, default: [], description: "Buildings as people say them: 158 or \"158동\", \"A동\"; empty: all" },
    ...MONEY,
    sort: SORT,
    size: { type: "integer", default: 30, max: 120, description: "How many 매물, up to 120 (the site gives 30 at a time, 2 s each). Next page: cursor" },
    brief: { type: "boolean", default: false, description: "true: each 매물 once, about 30 in one answer. Left out: the same 매물 as each other 중개사 posted it (how many and their price range stay) and picture addresses. For lists, comparisons and counts" },
    cursor: { type: "string", description: "The previous answer's cursor, for the next page" },
  },
  article: { article: { type: ["string", "integer"], required: true, description: "articleNumber (from naverland_listings)" } },
  trades: {
    complex: COMPLEX, pyeong: PYEONG,
    trade: { type: "string", default: "A1", enum: TRADE.slice(0, 3), words: { 매매: "A1", 전세: "B1", 월세: "B2" }, description: "A1 매매, B1 전세, B2 월세" },
    from: { type: "string", description: "YYYY-MM-DD; default a year ago" },
    to: { type: "string", description: "YYYY-MM-DD; default today" },
    type: TYPE,
  },
  prices: { complex: COMPLEX, pyeong: PYEONG,
    by_date: { type: "boolean", default: false, description: "true: one row for each date and source {date, cp, deal, deal_low, deal_high, deposit, deposit_low, deposit_high, rate_low, rate_high}, for more than a year, a file or a chart. false: one record for each source with its dates as keys" },
    each: { type: "string", enum: ["month", "year"], description: "Only the last 시세 of each month or year for each source, as by_date rows: ten years by year in one short answer. Do not call once per year. One source only: where: {\"cp\": \"kbstar\"} (KB), \"kab\" (한국부동산원), \"neonet\" (부동산뱅크)" },
    from: { type: "string", description: "YYYY-MM-DD; default a year ago" }, to: { type: "string", description: "YYYY-MM-DD; default today" }, type: TYPE },
  price_now: { complex: COMPLEX, pyeong: PYEONG, type: TYPE },
  area_listings: {
    near: { type: "string", description: "A place by name instead of a box: a station (강남역), a 동 (대치동), an elementary school (대치초), a complex, or \"latitude,longitude\" of any other place (kakao_places has them)" },
    within_m: { type: "integer", max: 8000, description: "With near: how far from it, in metres, at most 8000. Left out: 1500 around a district named without 역 or 동 (잠실), 800 around a station, school or complex, 1000 for a 동, 3000 for a 읍 or 면, 4000 for a 구, 8000 for a 시 or 군" },
    left: { type: "number", description: "Without near, a box: west longitude" }, right: { type: "number", description: "East longitude" },
    top: { type: "number", description: "North latitude" }, bottom: { type: "number", description: "South latitude" },
    ...MONEY,
    area_min: { type: "number", description: "전용면적 ㎡, at least" }, area_max: { type: "number", description: "전용면적 ㎡, at most" },
    walk_max: { type: "integer", description: "Minutes on foot to a subway station, at most" },
    floor: { type: "array", items: { type: "string", enum: Object.values(FLOOR_WORDS) }, words: FLOOR_WORDS, default: [], description: "In words: 1층, 저층, 중층, 고층, 탑층, 지하층; empty: any" },
    direction: { type: "array", items: { type: "string", enum: Object.values(DIRECTION_WORDS) }, words: DIRECTION_WORDS, default: [], description: "In words: 남향, 남동향, 남서향, 동향, 서향, 북향, 북동향, 북서향; empty: any" },
    households_min: { type: "integer", description: "세대수 of the complex, at least (대단지: 1000)" },
    built_within: { type: "integer", description: "Built within this many years (신축: 5, which in 2026 is 2021 and later)" },
    move_in_now: { type: "boolean", default: false, description: "true: only what can be moved into at once (즉시입주)" },
    trade: { type: "array", items: { type: "string", enum: TRADE }, words: TRADE_WORDS, default: ["A1", "B1"], description: "A1 매매, B1 전세, B2 월세, B3 단기임대" },
    kinds: { type: "array", items: { type: "string", enum: KINDS }, words: KIND_WORDS, default: ["A01", "A04", "B01"], description: "In words: 아파트, 오피스텔, 재건축, 분양권, 원룸, 빌라 (연립, 다세대, 도시형 too), 단독, 전원주택, 사무실, 상가, 건물, 상가주택, 공장, 창고, 토지, 지식산업센터, 숙박, 고시원, 재개발; or realEstateTypes (A01, C02, D01...). Default: 아파트, 재건축, 분양권" },
    sort: SORT,
    size: { type: "integer", default: 30, max: 120, description: "How many 매물, up to 120 (the site gives 30 at a time, 2 s each). Next page: cursor" },
    brief: { type: "boolean", default: false, description: "true: each 매물 once, about 30 in one answer. Left out: the same 매물 as each other 중개사 posted it (how many and their price range stay) and picture addresses. For lists, comparisons and counts" },
    cursor: { type: "string", description: "The previous answer's cursor, for the next page" },
  },
  redevelopment: {
    area: { type: "integer", required: true, description: "redevelopmentAreaNumber (naverland_search kind redevelopmentAreas)" },
    size: { type: "integer", default: 30, max: 30, description: "매물 per page, 1 to 30" },
    brief: { type: "boolean", default: false, description: "true: each 매물 once, about 30 in one answer. Left out: the same 매물 as each other 중개사 posted it (how many and their price range stay) and picture addresses. For lists, comparisons and counts" },
    cursor: { type: "string", description: "The previous answer's listings.cursor, for the next page of 매물" },
  },
  realtors: { complex: COMPLEX, page: { type: "integer", default: 0, description: "From 0" }, size: { type: "integer", default: 20, max: 50, description: "1 to 50" } },
};

function args<T>(name: string, a: Record<string, unknown>): T | Envelope {
  const v = validateInput(INPUTS[name]!, a);
  return v.ok ? v.value as T : bad(v.errors);
}
const isEnv = (v: unknown): v is Envelope => isRecord(v) && typeof v.ok === "boolean";
const sizeOk = (n: number): boolean => n >= 1 && n <= 50;
/** The listing addresses refuse 31 and more (HTTP 400, checked 2026-12-26; the one of a redevelopment area 2026-12-29). */
const PAGE = 30, MOST = 120;
const listSizeOk = (n: number): boolean => n >= 1 && n <= MOST;

/** The site pages with lastInfo plus the seed of the first page; without the seed the next page repeats 매물. */
type Cursor = { lastInfo: unknown[]; seed?: string };
function readCursor(c: string | undefined): Cursor | Envelope {
  if (c === undefined) return { lastInfo: [] };
  try {
    const p = JSON.parse(c) as unknown;
    if (Array.isArray(p)) return { lastInfo: p };
    if (isRecord(p) && Array.isArray(p.lastInfo)) return { lastInfo: p.lastInfo, ...(typeof p.seed === "string" ? { seed: p.seed } : {}) };
  } catch { /* falls through */ }
  return bad(["cursor is the previous answer's cursor; nothing was sent."]);
}
function page(d: Record<string, unknown>): Record<string, unknown> {
  const more = d.hasNextPage === true && Array.isArray(d.lastInfo);
  return { total: d.totalCount, has_next: d.hasNextPage, cursor: more ? JSON.stringify({ lastInfo: d.lastInfo, ...(typeof d.seed === "string" && d.seed !== "" ? { seed: d.seed } : {}) }) : null, rows: d.list };
}

/** As many 매물 as asked for, a page of the site's after another; one that fails leaves those that came, and where to go on. */
async function gather(size: number, from: Cursor, ask: (size: number, cur: Cursor) => Promise<Envelope>): Promise<Envelope> {
  let env = await ask(Math.min(size, PAGE), from);
  if (!env.ok || !isRecord(env.data)) return env;
  let last = page(env.data); const rows = Array.isArray(last.rows) ? [...last.rows as unknown[]] : [];
  // A page is asked for once and no more: the site may send fewer than asked and still have a next one.
  for (let left = Math.ceil(size / PAGE) - 1; left > 0 && rows.length < size && last.has_next === true && typeof last.cursor === "string"; left--) {
    const cur = readCursor(last.cursor); if (isEnv(cur)) break;
    const next = await ask(Math.min(size - rows.length, PAGE), cur);
    if (!next.ok || !isRecord(next.data)) { env = noted(env, `only ${rows.length} of the ${size} asked for: the next page failed (${String(next.error ?? "no answer")}). Go on with cursor`); break; }
    const more = page(next.data);
    if (!Array.isArray(more.rows) || more.rows.length === 0) { last = { ...more, cursor: null, has_next: false }; break; }
    rows.push(...more.rows as unknown[]); last = more;
  }
  return { ...env, data: { ...last, rows } };
}

/** 3200000000 was read as 3.2억: the amounts of a complex and of its 시세 in words beside the numbers. The percentages of leasePerDealRate also have a floor and a ceiling. */
const PRICES: Record<string, number> = Object.fromEntries(["dealMinPrice", "dealMaxPrice", "rentMinPrice", "rentMaxPrice", "rentMonthlyLeaseMinPrice", "rentMonthlyLeaseMaxPrice", "rentMonthlyMinPrice", "rentMonthlyMaxPrice", "dealAveragePrice", "leaseAveragePrice"].map((k) => [k, 1]));
function inWords(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(inWords);
  if (!isRecord(v)) return v;
  const out = withAmounts(v, PRICES) as Record<string, unknown>;
  for (const k of ["dealPriceRange", "depositPriceRange", "monthlyRentPrice"]) if (isRecord(out[k])) out[k] = withAmounts(out[k], { ceiling: 1, floor: 1, deposit: 1 });
  return out;
}
function priceRead(a: Record<string, unknown>): { price_read?: string } {
  const p = isRecord(a.priceInfo) ? a.priceInfo : {}, deposit = wonInWords(p.warrantyPrice);
  const said = a.tradeType === "A1" ? `매매 ${wonInWords(p.dealPrice)}` : a.tradeType === "B1" ? `전세 ${deposit}` : a.tradeType === "B2" || a.tradeType === "B3" ? `${a.tradeType === "B2" ? "월세" : "단기임대"} 보증금 ${deposit}, 월 ${wonInWords(p.rentPrice)}` : "undefined";
  return said.includes("undefined") ? {} : { price_read: said };
}
/** One 매물 without what repeats: its copies by other 중개사 (their number and prices stay) and the addresses of pictures (their number stays). */
function once(row: unknown): unknown {
  if (!isRecord(row)) return row;
  const { representativeArticleInfo: a, duplicatedArticleInfo: d, ...rest } = row, out: Record<string, unknown> = { ...rest };
  if (isRecord(a)) {
    const { articleMedia: _same, articleMediaDto: m, ...own } = a;
    // supplySpaceName "84" of a 전용 59.96㎡ home was read as 전용 84㎡.
    const s = isRecord(own.spaceInfo) ? own.spaceInfo : {}, m2 = (v: unknown): boolean => Number(v) > 0;
    const size = m2(s.exclusiveSpace) ? `전용 ${String(s.exclusiveSpace)}㎡${m2(s.supplySpace) ? ` (공급 ${String(s.supplySpace)}㎡, ${Math.round(Number(s.supplySpace) / 3.3058)}평)` : ""}` : undefined;
    out.representativeArticleInfo = { ...(size !== undefined ? { size_read: size } : {}), ...priceRead(own), ...own, ...(isRecord(m) ? { imageCount: m.imageCount } : {}) };
  } else if (a !== undefined) out.representativeArticleInfo = a;
  if (isRecord(d)) { const { articleInfoList: _copies, ...sum } = d; out.duplicatedArticleInfo = sum; } else if (d !== undefined) out.duplicatedArticleInfo = d;
  return out;
}
/** Said when those copies are what fills the answer: 30 매물 came as 2 to a page of it. */
const COPIES_FROM = 20_000;
function told(env: Envelope, rows: unknown, brief: boolean): Envelope {
  if (brief || !Array.isArray(rows)) return env;
  const size = (v: unknown): number => JSON.stringify(v)?.length ?? 0, left = size(rows) - size(rows.map(once));
  return left < COPIES_FROM ? env : noted(env, `${left} of the ${size(rows)} characters of these 매물 are the copies other 중개사 posted and picture addresses: brief: true leaves them out (their number and price range stay)`);
}
/** The site orders by the lowest (or highest) price any 중개사 posted: a row whose own price said 18.7억 stood first, for a copy at 16억. */
function ordered(sort: string): string | undefined {
  if (!sort.startsWith("PRICE_")) return undefined;
  const [word, key] = sort === "PRICE_ASC" ? ["lowest", "minPrice"] : ["highest", "maxPrice"];
  return `ordered by the ${word} price any 중개사 posted for the same 매물: duplicatedArticleInfo.representativePriceInfo (${key}) where a row has it, which can differ from representativeArticleInfo.priceInfo. 월세 counts as 보증금 + 100 x 월세`;
}
function listed(given: Envelope, brief: boolean, sort: string): Envelope {
  const env = noted(given, ordered(sort));
  if (!env.ok || !isRecord(env.data) || !Array.isArray(env.data.rows)) return env;
  return brief ? { ...env, data: { ...env.data, rows: env.data.rows.map(once) } } : told(env, env.data.rows, false);
}

/** The site refuses ten years of 시세 at once and takes five (2026-12-29). */
const YEARS_AT_ONCE = 5;
function periods(from: string, to: string): Array<[string, string]> | undefined {
  const day = (s: string): number => (/^\d{4}-\d{2}-\d{2}$/.test(s) ? Date.parse(`${s}T00:00:00Z`) : NaN), last = day(to), out: Array<[string, string]> = [];
  if (!(day(from) <= last)) return undefined;
  for (let at = day(from); at <= last;) {
    const d = new Date(at); d.setUTCFullYear(d.getUTCFullYear() + YEARS_AT_ONCE); d.setUTCDate(d.getUTCDate() - 1);
    const end = Math.min(d.getTime(), last);
    out.push([new Date(at).toISOString().slice(0, 10), new Date(end).toISOString().slice(0, 10)]);
    at = end + 86_400_000;
  }
  return out;
}
/** Two periods of the same sources put together: each source's dates of both. */
function joined(a: unknown, b: unknown): unknown {
  const out = new Map<unknown, Record<string, unknown>>();
  for (const s of [...(Array.isArray(a) ? a : []), ...(Array.isArray(b) ? b : [])].filter(isRecord)) {
    const had = out.get(s.cp) ?? {};
    out.set(s.cp, { ...had, ...Object.fromEntries(Object.entries(s).map(([k, v]) => [k, isRecord(v) && isRecord(had[k]) ? { ...had[k], ...v } : v])) });
  }
  return [...out.values()];
}
function byDate(sources: readonly unknown[]): Array<Record<string, unknown>> {
  const at = (v: unknown, day: string): unknown => (isRecord(v) ? v[day] : undefined) ?? null, end = (v: unknown, day: string, k: string): unknown => { const r = at(v, day); return isRecord(r) ? r[k] ?? null : null; };
  return sources.filter(isRecord).flatMap((s) => {
    const days = [...new Set(Object.values(s).filter(isRecord).flatMap((v) => Object.keys(v)))];
    return days.map((date) => ({
      date, cp: s.cp, deal: at(s.dealPrices, date), deal_low: end(s.dealPriceRanges, date, "floor"), deal_high: end(s.dealPriceRanges, date, "ceiling"),
      deposit: at(s.depositPrices, date), deposit_low: end(s.depositPriceRanges, date, "floor"), deposit_high: end(s.depositPriceRanges, date, "ceiling"),
      rate_low: end(s.leasePerDealRates, date, "floor"), rate_high: end(s.leasePerDealRates, date, "ceiling"),
    }));
  }).sort((x, y) => x.date.localeCompare(y.date));
}

interface Box { left: number; right: number; top: number; bottom: number }
interface Limits { floor: string[]; direction: string[]; households_min: number; built_within: number; move_in_now: boolean; price_min: number; price_max: number; deposit_min: number; deposit_max: number; rent_min: number; rent_max: number; area_min: number; area_max: number; walk_max: number }
interface Place { name: string; x: number; y: number; reach: number; others: string[] }
/** The conditions as the site's own map sends them. Prices are 원: "1000" for 1천만 would silently find nothing. */
function limitsOf(a: Partial<Limits>): Record<string, unknown> | Envelope {
  const won = (["price_min", "price_max", "deposit_min", "deposit_max", "rent_min", "rent_max"] as const).filter((k) => a[k] !== undefined && a[k]! > 0 && a[k]! < 10_000);
  if (won.length > 0) return bad([`${won.join(", ")} ${won.length > 1 ? "are" : "is"} in 원, not 만원: 1천만원 is 10000000, 100만원 is 1000000; nothing was sent.`]);
  const turned = (["price", "deposit", "rent", "area"] as const).find((k) => a[`${k}_min`] !== undefined && a[`${k}_max`] !== undefined && a[`${k}_min`]! > a[`${k}_max`]!);
  if (turned !== undefined) return bad([`${turned}_min (${a[`${turned}_min`]}) is more than ${turned}_max (${a[`${turned}_max`]}); nothing was sent.`]);
  const range = (min?: number, max?: number): Record<string, number> | undefined => (min === undefined && max === undefined ? undefined : { ...(min !== undefined ? { min } : {}), ...(max !== undefined ? { max } : {}) });
  const space = range(a.area_min, a.area_max);
  return Object.fromEntries(Object.entries({
    dealPrice: range(a.price_min, a.price_max), warrantyPrice: range(a.deposit_min, a.deposit_max), rentPrice: range(a.rent_min, a.rent_max),
    space, filtersExclusiveSpace: space === undefined ? undefined : true, walkingMinuteToSubwayStation: range(undefined, a.walk_max),
    floorTypes: a.floor?.length ? a.floor : undefined, directionTypes: a.direction?.length ? a.direction : undefined, moveInTypes: a.move_in_now ? ["MVF01"] : undefined,
    householdNumber: range(a.households_min), approvalElapsedYear: range(undefined, a.built_within === undefined ? undefined : a.built_within + 1),   // the site counts the year of completion as the first: a home of 2021 is 6 in 2026
  }).filter(([, v]) => v !== undefined));
}
const MONEY_KEYS = ["price_min", "price_max", "deposit_min", "deposit_max", "rent_min", "rent_max"] as const;
/** The 매물 of a page that are within the money asked for: 매매 by its price, 전세 and 월세 by the 보증금, 월세 by the 월세 too. */
function within(env: Envelope, a: Partial<Limits> & { trade?: string[]; sort?: string }): Envelope {
  if (!env.ok || !isRecord(env.data) || !Array.isArray(env.data.rows) || MONEY_KEYS.every((k) => a[k] === undefined)) return env;
  const rows = env.data.rows as unknown[], ok = (v: unknown, min?: number, max?: number): boolean => Number(v) >= (min ?? 0) && Number(v) <= (max ?? Infinity);
  const asks = (k: "price" | "deposit" | "rent"): boolean => a[`${k}_min`] !== undefined || a[`${k}_max`] !== undefined;
  const last = rows.at(-1), top = isRecord(last) && isRecord(last.representativeArticleInfo) ? last.representativeArticleInfo : {}, many = isRecord(last) && isRecord(last.duplicatedArticleInfo) && isRecord(last.duplicatedArticleInfo.representativePriceInfo) ? last.duplicatedArticleInfo.representativePriceInfo : {};
  const lowest = (k: string): number => { const m = many[k]; return isRecord(m) && Number(m.minPrice) > 0 ? Number(m.minPrice) : Number(isRecord(top.priceInfo) ? top.priceInfo[k] : 0); };
  const only = a.trade?.length === 1 && a.sort === "PRICE_ASC" ? a.trade[0] : undefined;
  const done = (only === "A1" && a.price_max !== undefined && lowest("dealPrice") > a.price_max) || (only === "B1" && a.deposit_max !== undefined && lowest("warrantyPrice") > a.deposit_max);
  const fit = rows.filter((r) => {
    const x = isRecord(r) && isRecord(r.representativeArticleInfo) ? r.representativeArticleInfo : {}, p = isRecord(x.priceInfo) ? x.priceInfo : {};
    if (x.tradeType === "A1") return asks("price") ? ok(p.dealPrice, a.price_min, a.price_max) : false;
    if (!asks("deposit") && !asks("rent")) return false;
    return ok(p.warrantyPrice, a.deposit_min, a.deposit_max) && (!asks("rent") || (x.tradeType !== "B1" && ok(p.rentPrice, a.rent_min, a.rent_max)));
  });
  return noted({ ...env, data: { ...env.data, rows: fit } }, `${fit.length} of the ${rows.length} 매물 read are within the money asked for; total (${String(env.data.total)}) counts them all${done ? "" : env.data.has_next === true ? ", and there are more to read: cursor, with the same limits" : ", and all were read"}${done ? "; cheapest first, and the last one read is over the limit: no cheaper one is left" : ""}`);
}
/**
 * The site answers by map tiles, for about one screen at the zoom sent: 2 매물 of 405 at zoom 16 for a square of 10 km. The zoom that
 * covers the box, measured: nothing inside was missing at 1, 2, 4 and 8 km from the middle. 12 is refused.
 */
function zoomFor(b: Box): number | undefined {
  const km = Math.max((b.top - b.bottom) * 111.32, (b.right - b.left) * 111.32 * Math.cos((((b.top + b.bottom) / 2) * Math.PI) / 180)) / 2;
  return ([[1, 16], [2, 15], [4, 14], [8, 13]] as const).find(([most]) => km <= most * 1.01)?.[1];
}
/** How far to look around a place when nobody says: a station's surroundings, a 군 of 40 km. */
function reachOf(kind: string, name: string): number {
  if (kind !== "legalDivisions") return 800;
  return /[시군도]$/.test(name) ? 8000 : /구$/.test(name) ? 4000 : /[읍면]$/.test(name) ? 3000 : 1000;
}
function around(p: Place, m: number): Box {
  const dy = m / 111_320, dx = dy / Math.cos((p.y * Math.PI) / 180);
  return { left: p.x - dx, right: p.x + dx, top: p.y + dy, bottom: p.y - dy };
}
/** How far from the middle of a 시, 도 or 군, and of a 구 or 동, a station said to be in it can stand. */
const REGION_KM = 60, DISTRICT_KM = 12;
/** Where a name is: the kind its ending says first, then the others. */
async function placeOf(ctx: ConnectorContext, near: string): Promise<Place | Envelope> {
  const point = /^\s*(3[2-9]\.\d+)\s*,\s*(12[4-9]\.\d+|13[0-2]\.\d+)\s*$/.exec(near);
  if (point !== null) return { name: near.trim(), x: Number(point[2]), y: Number(point[1]), reach: 800, others: [] };
  const word = near.trim().replace(/\s*(?:근처|주변|인근)$/, "").replace(/초등학교$/, "초"), kinds = ["subwayStations", "legalDivisions", "elementarySchool", "complexes"];
  const named = word.replace(/\s*(?:아파트|오피스텔|주상복합)$/, "");
  const first = /역$/.test(word) ? 0 : /[동구읍면리가시군도]$/.test(word) ? 1 : /초$/.test(word) ? 2 : 3;
  // 강릉 and 양평 are the 시 and the 군, 강남 and 판교 the stations; a complex's name (은마) is none of them.
  const bare = first === 3 && word === named;
  // The complexes' names leave 아파트 out.
  const asked: Array<[string, string]> = [...(bare ? [["legalDivisions", word], ["subwayStations", `${word}역`]] as Array<[string, string]> : []), [kinds[first]!, first === 3 ? named : word], ...kinds.filter((k, i) => i !== first && !(bare && k === "subwayStations")).map((k): [string, string] => [k, k === "complexes" ? named : word])];
  for (const [i, [kind, keyword]] of asked.entries()) {
    let env = await call(ctx, `/search/autocomplete/${kind}`, { query: [["keyword", keyword], ["page", "0"]] });
    if (!env.ok) return env;
    // 광주 북구 is 전남광주시 북구 here, and is not found under its old name: the last word, with the others somewhere in the name.
    const words = keyword.split(/\s+/);
    if (kind === "legalDivisions" && words.length > 1 && isRecord(env.data) && !(Number(env.data.totalCount) > 0)) {
      const wide = await call(ctx, `/search/autocomplete/${kind}`, { query: [["keyword", words.at(-1)!], ["page", "0"]] });
      if (wide.ok && isRecord(wide.data) && Array.isArray(wide.data.list)) env = { ...wide, data: { ...wide.data, list: wide.data.list.filter(isRecord).filter((r) => words.slice(0, -1).every((w) => String(r.legalDivisionName ?? "").includes(w.replace(/(?:특별시|광역시|특별자치시|시|도)$/, "")))) } };
    }
    // 마포구 공덕역, 부산 해운대역: the site knows a station and a school by the bare name only. The one nearest to the region is meant.
    let near: Place | undefined;
    if ((kind === "subwayStations" || kind === "elementarySchool") && words.length > 1 && isRecord(env.data) && !(Number(env.data.totalCount) > 0)) {
      const region = await placeOf(ctx, words.slice(0, -1).join(" "));
      if (!isEnv(region)) {
        near = region;
        env = await call(ctx, `/search/autocomplete/${kind}`, { query: [["keyword", words.at(-1)!], ["page", "0"]] });
        if (!env.ok) return env;
      }
    }
    let found = (isRecord(env.data) && Array.isArray(env.data.list) ? env.data.list.filter(isRecord) : []).flatMap((r) => {
      const c = r.coordinates, name = [r.stationName, r.schoolName, r.complexName, r.legalDivisionName].find((n) => typeof n === "string") as string | undefined;
      if (!isRecord(c) || typeof c.xCoordinate !== "number" || typeof c.yCoordinate !== "number") return [];
      return [{ name: name !== undefined && name !== r.legalDivisionName && typeof r.legalDivisionName === "string" ? `${name} (${r.legalDivisionName})` : name ?? word, x: c.xCoordinate, y: c.yCoordinate }];
    });
    if (near !== undefined) {
      // "부산" alone is found as 부산역: how wide the region is goes by the word, not by what was found for it.
      const p = near, km = (f: { x: number; y: number }): number => Math.hypot((f.x - p.x) * 111.32 * Math.cos((p.y * Math.PI) / 180), (f.y - p.y) * 111.32);
      found = found.filter((f) => km(f) <= (/[구동읍면리가]$/.test(words.at(-2)!) ? DISTRICT_KM : REGION_KM)).sort((a, b) => km(a) - km(b)).slice(0, 1);
    }
    // 시청역 stands in Seoul, Daejeon and Busan, all under the one name.
    const same = kind === "subwayStations" ? found.filter((f) => f.name === found[0]!.name).length : 0;
    if (same > 1) found = [found[0]!, { ...found[0]!, name: `${same - 1} more stations named ${found[0]!.name} in other cities: put the city before the name for one of them, such as "부산 ${found[0]!.name}"` }, ...found.filter((f) => f.name !== found[0]!.name)];
    if (bare && i === 0 && !new RegExp(`(?:^|\\s)${word.replace(/[^\p{L}\p{N}]/gu, "")}[시군]$`, "u").test(found[0]?.name ?? "")) continue;
    if (found.length > 0) return { ...found[0]!, reach: bare && kind === "subwayStations" ? 1500 : reachOf(kind, found[0]!.name), others: found.slice(1).map((f) => f.name).filter((n) => !n.startsWith(found[0]!.name)).slice(0, 3) };
  }
  return bad([`no place "${near}" here: give a station (강남역), a 동 (대치동), an elementary school (대치초) or a complex. For any other place (a beach, a park, a building) take its coordinates from kakao_places and give them as near: "37.8055,128.9080" (latitude,longitude). No 매물 were looked up.`]);
}

/**
 * "강남역 오피스텔" finds the complexes named so, a part of those there: a small model then asked for the 매물 of each, 41 calls.
 * "강릉 전원주택" finds none, and it told the user that there is no way to look.
 */
function aroundInstead(env: Envelope, keyword: string, kind: string): Envelope {
  if (!env.ok) return env;
  const said = keyword.trim(), total = isRecord(env.data) ? Number(env.data.totalCount) : 0;
  const found = /(?:^|\s)(단독주택|전원주택|다가구|한옥|토지|땅|임야|빌라|연립|다세대|원룸|투룸|상가주택|상가|사무실|건물|빌딩|공장|창고|지식산업센터|오피스텔|아파트)(?=\s|$)/.exec(said)?.[1];
  let place = /(\S+역|\S+동)(?=\s|$)/.exec(said)?.[1];
  if (kind !== "complexes") place = total > 0 ? said : undefined;
  else if (place !== undefined) {
    // A place alone or with a kind (강남역, 홍대입구역 근처 오피스텔) is no complex's name, however few are found; 대치동 은마 is.
    const rest = said.replace(place, "").replace(found ?? /$^/, "").replace(/근처|주변|인근|매매|전세|월세|매물/g, "").trim();
    if (rest !== "" && !(total > 3)) return env;
  } else if (found !== undefined && !/아파트|오피스텔/.test(found)) place = said.replace(found, "").replace(/근처|주변|인근|매매|전세|월세|매물/g, "").trim();   // no complex is a 전원주택
  if (place === undefined || place === "") return env;
  const call = `naverland_area_listings({"near": "${place}", "kinds": ["${found ?? "아파트"}"], "trade": ["매매"], "price_max": 500000000, "sort": "PRICE_ASC", "brief": true})`;
  return noted(env, `${kind === "complexes" ? `these are complexes with these words in the name or address, not all there are. ` : ""}For 매물 of any kind around ${place} (아파트, 오피스텔, 빌라, 단독, 전원주택, 토지, 상가, 사무실...) use one call, not one for each complex: ${call}, with the kinds, the trade (매매, 전세, 월세) and the 원 limits asked for (price_max, deposit_max, rent_max), or without limits`);
}

/** One 구역 can stand here under two numbers (one for each 동), each with 매물 of its own: the cheapest of one is not the cheapest of the 구역. */
function sameName(env: Envelope): string | undefined {
  const list = env.ok && isRecord(env.data) && Array.isArray(env.data.list) ? env.data.list.filter(isRecord) : [], by = new Map<string, unknown[]>();
  for (const r of list) if (typeof r.name === "string") by.set(r.name, [...(by.get(r.name) ?? []), r.redevelopmentAreaNumber]);
  const twice = [...by].filter(([, n]) => n.length > 1);
  return twice.length === 0 ? undefined : `${twice.map(([name, n]) => `${name} is listed under ${n.length} numbers (${n.join(", ")})`).join("; ")}: each has 매물 of its own, so call naverland_redevelopment for every one before saying how many there are or which is the cheapest`;
}

/** Rows in order of date: the last one of each month or year for each source. */
function lastOfEach(rows: Array<Record<string, unknown>>, each: "month" | "year"): Array<Record<string, unknown>> {
  const last = new Map<string, Record<string, unknown>>();
  for (const r of rows) { const k = `${String(r.date).slice(0, each === "year" ? 4 : 7)} ${String(r.cp)}`; last.delete(k); last.set(k, r); }
  return [...last.values()];
}

/** Reads the JSON object that starts at s[i] ('{'), honouring strings. */
function objectAt(s: string, i: number): string | undefined {
  let depth = 0; let inStr = false;
  for (let k = i; k < s.length; k++) {
    const c = s[k];
    if (inStr) { if (c === "\\") k++; else if (c === "\"") inStr = false; continue; }
    if (c === "\"") inStr = true;
    else if (c === "{") depth++;
    else if (c === "}") { depth--; if (depth === 0) return s.slice(i, k + 1); }
  }
  return undefined;
}

/** 158 is 158동, whose number on the site is another one: sent as it is, it found nothing and said nothing. */
async function dongNumbers(ctx: ConnectorContext, complex: number, asked: ReadonlyArray<string | number>): Promise<number[] | Envelope> {
  const env = await call(ctx, "/complex/buildingList", { query: [["complexNumber", String(complex)]] });
  if (!env.ok) return env;
  const all = (Array.isArray(env.data) ? env.data : []).filter(isRecord).map((b) => ({ number: Number(b.number ?? b.dongNumber), name: String(b.name ?? b.dongName ?? "").replace(/동$/, "") }));
  const out: number[] = [];
  for (const d of asked) {
    const said = String(d).trim().replace(/동$/, ""), hit = all.find((b) => b.name.toLowerCase() === said.toLowerCase());
    if (hit === undefined) return bad([`this complex has no ${said}동. It has ${all.slice(0, 80).map((b) => b.name).join(", ")}${all.length > 80 ? ` and ${all.length - 80} more` : ""}; no 매물 were looked up.`]);
    out.push(hit.number);
  }
  return out;
}

/** The 매물's data from the article page's React Query state. */
export function articleFromPage(html: string): Record<string, unknown> | undefined {
  const rsc = [...html.matchAll(/self\.__next_f\.push\(\[1,"((?:[^"\\]|\\.)*)"\]\)/g)].map((m) => { try { return JSON.parse(`"${m[1]}"`) as string; } catch { return ""; } }).join("");
  const at = rsc.indexOf("\"result\":{\"priceInfo\"");
  if (at < 0) return undefined;
  const start = rsc.lastIndexOf("{\"isSuccess\"", at);
  const text = start >= 0 ? objectAt(rsc, start) : undefined;
  if (text === undefined) return undefined;
  try { const o = JSON.parse(text) as Record<string, unknown>; return isRecord(o.result) ? o.result : undefined; } catch { return undefined; }
}

const handlers: Record<string, (a: Record<string, unknown>, ctx: ConnectorContext) => Promise<Envelope>> = {
  async search(raw, ctx) {
    const a = args<{ keyword: string; kind: string; page: number }>("search", raw); if (isEnv(a)) return a;
    const find = (keyword: string): Promise<Envelope> => call(ctx, `/search/autocomplete/${a.kind}`, { query: [["keyword", keyword], ["page", String(a.page)]] });
    const none = (env: Envelope): boolean => env.ok && a.page === 0 && (env.data as { totalCount?: unknown } | null)?.totalCount === 0;
    const add = (e: Envelope, note: string): Envelope => ({ ...e, note: [e.note, note].filter(Boolean).join("; ") });
    const env = await find(a.keyword);
    if (a.kind === "redevelopmentAreas") { const same = sameName(env); if (none(env)) return add(env, `Naver lists no 재개발·재건축 구역 under "${a.keyword}". For the 재건축 of an 아파트: kbland_search({"query": "${a.keyword}"}), then kbland_redevelopment with its COMPLEX_NO (사업시행단계, dates); empty there too: neither site has a project for it`); return same === undefined ? env : add(env, same); }
    if (a.kind === "legalDivisions" || a.kind === "subwayStations") return aroundInstead(env, a.keyword, a.kind);
    if (a.kind !== "complexes") return env;
    const instead = aroundInstead(env, a.keyword, a.kind); if (!none(env) || instead !== env) return instead;
    // Its names leave the word out: 은마아파트 finds nothing, 은마 does. Nor do they know a place people say that is no 동 (분당 시범현대).
    const whole = a.keyword.trim(), named = whole.replace(/\s*(?:아파트|오피스텔|주상복합)\s*$/, "").trim(), placeless = named.replace(/^\S+\s+/, "");
    let bare = whole, again = env;
    for (const k of new Set([named, placeless])) {
      if (k.length < 2 || k === whole) continue;
      const e = await find(k); if (!e.ok) return add(env, `"${k}" was not looked for: ${String(e.error ?? "no answer")}`);
      bare = k; again = e; if (!none(e)) break;
    }
    return none(again) ? add(env, "no complex has this name here: try a part of the name, or its 동 before it (대치동 은마); kbland_search knows other spellings")
      : add(again, `nothing for "${a.keyword}": searched "${bare}"${bare === placeless && bare !== named ? ", without the place: see that legalDivisionName is the one meant" : " (the names here leave such a word out)"}`);
  },
  async complex(raw, ctx) {
    const a = args<{ complex: number; floor_plans: boolean }>("complex", raw); if (isEnv(a)) return a;
    const q: Q = [["complexNumber", String(a.complex)]];
    const summary = await call(ctx, "/complex/mapComplexSummaryInfo", { query: q }); if (!summary.ok) return summary;
    const pyeongs = await call(ctx, "/complex/pyeongList", { query: q }); if (!pyeongs.ok) return pyeongs;
    const buildings = await call(ctx, "/complex/buildingList", { query: q });
    const list = Array.isArray(pyeongs.data) ? (pyeongs.data as Array<Record<string, unknown>>) : [];
    const spoken = bySpokenSize(typesOf(list), "pyeong");
    const shown = Array.isArray(pyeongs.data) && !a.floor_plans ? list.map(({ floorPlanUrls: _f, ...rest }) => rest) : pyeongs.data;
    return { ...summary, ...(spoken ? { note: spoken.note } : {}), data: { ...(spoken ? { sizes: spoken.sizes } : {}), summary: inWords(summary.data), pyeongs: shown, buildings: buildings.ok ? (Array.isArray(buildings.data) ? (buildings.data as Array<Record<string, unknown>>).map(({ coordinates: _c, ...rest }) => rest) : buildings.data) : { error: buildings.error } } };
  },
  async listing_stats(raw, ctx) {
    const a = args<{ complex: number }>("listing_stats", raw); if (isEnv(a)) return a;
    const env = await call(ctx, "/complex/article/stats", { query: [["complexNumber", String(a.complex)]] });
    return env.ok ? { ...env, data: inWords(env.data) } : env;
  },
  async listings(raw, ctx) {
    const a = args<Partial<Limits> & { complex: number; trade: string[]; pyeong: number[]; dong: Array<string | number>; sort: string; size: number; brief: boolean; cursor?: string }>("listings", raw); if (isEnv(a)) return a;
    const wrong = limitsOf(a); if (isEnv(wrong)) return wrong;
    // The site's list of a complex takes no price: as many as one call may read are read, cheapest first unless asked otherwise, and kept here.
    const kept = MONEY_KEYS.some((k) => a[k] !== undefined);
    if (kept) {
      a.size = MOST; if (a.sort === "RANKING_DESC") a.sort = "PRICE_ASC";   // the default is filled in before this
      const has = (k: string): boolean => MONEY_KEYS.some((x) => x.startsWith(k) && a[x] !== undefined);
      if (a.trade.length === 0) a.trade = [...(has("price") ? ["A1"] : []), ...(has("deposit") && !has("rent") ? ["B1"] : []), ...(has("deposit") || has("rent") ? ["B2"] : [])];
    }
    if (!listSizeOk(a.size)) return bad([`size is 1 to ${MOST} (got ${a.size}); nothing was sent.`]);
    const cur = readCursor(a.cursor); if (isEnv(cur)) return cur;
    const dongs = a.dong.length === 0 ? [] : await dongNumbers(ctx, a.complex, a.dong); if (!Array.isArray(dongs)) return dongs;
    const ask = (pyeongTypes: number[]): Promise<Envelope> => gather(a.size, cur, (size, at) => call(ctx, "/complex/article/list", { body: { size, complexNumber: a.complex, tradeTypes: a.trade, pyeongTypes, dongNumbers: dongs, userChannelType: "PC", articleSortType: a.sort, ...at } }));
    const env = await ask(a.pyeong);
    if (!env.ok || !isRecord(env.data)) return env;
    if (a.pyeong.length > 0 && Number(env.data.total) === 0) {
      const ids: number[] = [], notes: string[] = [];
      for (const n of a.pyeong) {
        const types = await sizeOf(ctx, a.complex, n);
        if (types !== undefined && isEnv(types)) return types;
        ids.push(...(types?.map((t) => Number(t.id)) ?? [n]));
        if (types !== undefined) notes.push(sizeNote(n, "pyeong", types, types));
      }
      if (notes.length > 0) {
        const again = await ask(ids);
        return listed(within(noted(again, `${notes.join("; ")}. For the next page give those numbers with the cursor`), a), a.brief, a.sort);
      }
    }
    let out = env;
    if (Number(env.data.total) > 0) for (const n of a.pyeong) out = noted(out, await mixedUp(ctx, a.complex, n));
    return listed(within(out, a), a.brief, a.sort);
  },
  async article(raw, ctx) {
    const given = args<{ article: string | number }>("article", raw); if (isEnv(given)) return given;
    const a = { article: String(given.article).trim() };
    if (!/^\d+$/.test(a.article)) return bad(["article is the articleNumber, digits only; nothing was sent."]);
    const page = await ctx.siteFetch({ method: "GET", path: `/articles/${a.article}` });
    if (!page.ok) return page;
    const html = typeof page.data === "string" ? page.data : "";
    const info = articleFromPage(html);
    // The page itself is no answer: it came as 45,000 characters of HTML beside the error.
    if (info === undefined) { const { data: _page, ...rest } = page; return { ...rest, ok: false, cause: "upstream_error", error: `naverland: no 매물 ${a.article} on its page: it was taken down (sold, or its time ran out), or the number is another one. naverland_listings gives the ones there are now.` }; }
    const q: Q = [["articleNumber", a.article]];
    const extra: Record<string, unknown> = {};
    for (const [k, p] of [["maintenance_fee", "/article/maintenanceFee"], ["agent_fee", "/article/agentFee"], ["tax", "/article/tax"]] as const) {
      const e = await call(ctx, p, { query: q }); extra[k] = e.ok ? e.data : { error: e.error };
    }
    return { ...page, data: { ...info, ...extra } };
  },
  async trades(raw, ctx) {
    const a = args<{ complex: number; pyeong: number; trade: string; from?: string; to?: string; type?: string }>("trades", raw); if (isEnv(a)) return a;
    if (periods(a.from ?? yearAgo(), a.to ?? today()) === undefined) return bad([`from and to are days as YYYY-MM-DD, from before to (got ${a.from ?? yearAgo()}, ${a.to ?? today()}); nothing was sent.`]);
    const type = a.type ?? await complexType(ctx, a.complex); if (isEnv(type)) return type;
    const ask = (pyeong: number): Promise<Envelope> => call(ctx, "/complex/pyeong/realPrice/list", { query: [["complexNumber", String(a.complex)], ["pyeongTypeNumber", String(pyeong)], ["startDate", a.from ?? yearAgo()], ["endDate", a.to ?? today()], ["tradeType", a.trade], ["realEstateType", type]] });
    const env = await ask(a.pyeong);
    if (!nothing(env)) return env.ok ? noted(env, await mixedUp(ctx, a.complex, a.pyeong)) : env;
    const types = await sizeOf(ctx, a.complex, a.pyeong);
    if (types === undefined || isEnv(types)) return types ?? env;
    const areas = exactAreas(types), rows: Array<Record<string, unknown>> = [];
    for (const t of areas.asked) {
      const one = await ask(Number(t.ask.id));
      if (!one.ok) return one;
      if (Array.isArray(one.data)) rows.push(...one.data.filter(isRecord).map((r) => ({ ...r, exclusiveArea: t.area })));
    }
    rows.sort((x, y) => String(y.tradeDate).localeCompare(String(x.tradeDate)));
    return { ...env, data: rows, note: areasNote(a.pyeong, "pyeong", areas) };
  },
  async prices(raw, ctx) {
    const a = args<{ complex: number; pyeong: number; from?: string; to?: string; type?: string; by_date: boolean; each?: "month" | "year" }>("prices", raw); if (isEnv(a)) return a;
    const from = a.from ?? yearAgo(), to = a.to ?? today(), spans = periods(from, to);
    if (spans === undefined) return bad([`from and to are days as YYYY-MM-DD, from before to (got ${from}, ${to}); nothing was sent.`]);
    const type = a.type ?? await complexType(ctx, a.complex); if (isEnv(type)) return type;
    const env = await forSize(ctx, a, async (pyeong) => {
      let out: Envelope | undefined;
      for (const [start, end] of spans) {
        const one = await call(ctx, "/complex/marketPrice/list", { query: [["complexNumber", String(a.complex)], ["pyeongTypeNumber", String(pyeong)], ["realEstateType", type], ["startDate", start], ["endDate", end], ...CP.map((c): [string, string] => ["cpList[]", c])] });
        if (!one.ok) return one;
        out = out === undefined ? one : { ...one, params: { ...(isRecord(one.params) ? one.params : {}), startDate: from }, data: joined(out.data, one.data) };
      }
      return out!;
    });
    if (!env.ok || !Array.isArray(env.data)) return env;
    if (a.each !== undefined) return noted({ ...env, data: lastOfEach(byDate(env.data), a.each) }, `the last 시세 of each ${a.each} for each source (cp), not an average; sources differ, so do not mix them`);
    if (a.by_date) return { ...env, data: byDate(env.data) };
    return JSON.stringify(env.data).length < COPIES_FROM * 2 ? env : noted(env, "long: by_date: true gives one row for each date and source instead, which can be read in parts, filtered with where and saved as a table");
  },
  async price_now(raw, ctx) {
    const a = args<{ complex: number; pyeong: number; type?: string }>("price_now", raw); if (isEnv(a)) return a;
    const type = a.type ?? await complexType(ctx, a.complex); if (isEnv(type)) return type;
    const env = await forSize(ctx, a, (pyeong) => call(ctx, "/complex/marketPrice/recent", { query: [["complexNumber", String(a.complex)], ["pyeongTypeNumber", String(pyeong)], ["realEstateType", type], ...CP.map((c): [string, string] => ["cpList[]", c])] }));
    return env.ok ? { ...env, data: inWords(env.data) } : env;
  },
  async area_listings(raw, ctx) {
    const a = args<Partial<Box> & Partial<Limits> & { near?: string; within_m?: number; trade: string[]; kinds: string[]; sort: string; size: number; brief: boolean; cursor?: string }>("area_listings", raw); if (isEnv(a)) return a;
    const limits = limitsOf(a); if (isEnv(limits)) return limits;
    if (a.near === undefined && (a.left === undefined || a.right === undefined || a.top === undefined || a.bottom === undefined)) return bad(["say where: near (a station, 동, school or complex by name) or the box left, right, top, bottom; nothing was sent."]);
    if (a.near === undefined && (a.left! >= a.right! || a.bottom! >= a.top!)) return bad(["the box needs left < right and bottom < top; nothing was sent."]);
    if (!listSizeOk(a.size)) return bad([`size is 1 to ${MOST} (got ${a.size}); nothing was sent.`]);
    const cur = readCursor(a.cursor); if (isEnv(cur)) return cur;
    const place = a.near === undefined ? undefined : await placeOf(ctx, a.near); if (place !== undefined && isEnv(place)) return place;
    const box: Box = place === undefined ? { left: a.left!, right: a.right!, top: a.top!, bottom: a.bottom! } : around(place, a.within_m ?? place.reach);
    const zoom = zoomFor(box); if (zoom === undefined) return bad(["the box is too large: at most 16 km from side to side, as the site leaves out what is farther; ask for several boxes or places (each 읍 or 구). Nothing was searched."]);
    const env = await gather(a.size, cur, (size, at) => call(ctx, "/article/boundedArticles", { body: {
      filter: { tradeTypes: a.trade, realEstateTypes: a.kinds.includes("C02") ? [...new Set([...a.kinds, ...VILLA])] : a.kinds, roomCount: [], bathRoomCount: [], optionTypes: [], oneRoomShapeTypes: [], moveInTypes: [], filtersExclusiveSpace: false, floorTypes: [], directionTypes: [], hasArticlePhoto: false, isAuthorizedByOwner: false, parkingTypes: [], entranceTypes: [], hasArticle: false, ...limits },
      boundingBox: box, precision: zoom, userChannelType: "PC",
      articlePagingRequest: { size, articleSortType: a.sort, ...at },
    } }));
    return listed(place === undefined ? env : noted(env, `within ${a.within_m ?? place.reach} m (a square; a few just outside it are counted too) of ${place.name}${/[동구읍면리가시군도]$/.test(place.name) ? " (its middle): its neighbours are in it too, and a large one is not whole (within_m, up to 8000); representativeArticleInfo.address.sector names the 동 of each" : ""}${place.others.length > 0 ? `; other places of this name: ${place.others.join(", ")}` : ""}`), a.brief, a.sort);
  },
  async redevelopment(raw, ctx) {
    const a = args<{ area: number; size: number; brief: boolean; cursor?: string }>("redevelopment", raw); if (isEnv(a)) return a;
    if (a.size < 1 || a.size > PAGE) return bad([`size is 1 to ${PAGE} (got ${a.size}); nothing was sent.`]);
    const cur = readCursor(a.cursor); if (isEnv(cur)) return cur;
    const q: Q = [["redevelopmentAreaNumber", String(a.area)]];
    const info = await call(ctx, "/complex/redevelopment", { query: q }); if (!info.ok) return info;
    if (!isRecord(info.data) || Object.keys(info.data).length === 0) return bad([`no 재개발 구역 has the number ${a.area}: find it with naverland_search({"keyword": "한남3구역", "kind": "redevelopmentAreas"}) (redevelopmentAreaNumber).`]);
    const stats = await call(ctx, "/complex/redevelopmentArea/articleStats", { query: q });
    const list = await call(ctx, "/complex/redevelopmentArea/articleList", { body: { size: a.size, redevelopmentAreaNumber: a.area, tradeTypes: [], userChannelType: "PC", articleSortType: "RANKING_DESC", ...cur } });
    const l = list.ok && isRecord(list.data) ? list.data : undefined, rows = l !== undefined && Array.isArray(l.list) ? l.list as unknown[] : undefined;
    const listings = l === undefined ? { error: list.error ?? "no list" } : { ...l, ...(rows !== undefined && a.brief ? { list: rows.map(once) } : {}), cursor: page(l).cursor };
    return told({ ...info, data: { info: info.data, listing_stats: stats.ok ? stats.data : { error: stats.error }, listings } }, rows, a.brief);
  },
  async realtors(raw, ctx) {
    const a = args<{ complex: number; page: number; size: number }>("realtors", raw); if (isEnv(a)) return a;
    if (!sizeOk(a.size)) return bad([`size is 1 to 50 (got ${a.size}); nothing was sent.`]);
    const env = await call(ctx, "/realtor/list", { query: [["complexNumber", String(a.complex)], ["orderType", "ARTICLE_COUNT_ORDER_DESC"], ["pageSize", String(a.size)], ["pageNumber", String(a.page)]] });
    // The site gives the page and no count: a full page is all that tells that others may follow.
    const full = Array.isArray(env.data) && env.data.length >= a.size ? `${env.data.length} 중개사, as many as were asked for: there may be more, page: ${a.page + 1} gives the next` : undefined;
    return env.ok ? { ...env, note: [env.note, full, "articleCount counts all the 매물 of the office, in every complex (the same numbers come for any of its complexes), so it does not say how many it has here"].filter(Boolean).join("; ") } : env;
  },
};

const DESCRIPTIONS: Record<string, string> = {
  search: "Search 네이버페이 부동산: complexes (complexNumber, complexName, type, legalDivisionName/Number, coordinates), or legalDivisions, subwayStations, elementarySchool, redevelopmentAreas (redevelopmentAreaNumber), presales. {hasNextPage, totalCount, list}.",
  complex: "One complex: sizes (each size people say, such as 전용 84㎡, with its pyeong numbers), summary (complexInfo: name, type, buildingCount, totalHouseholdNumber, address, 사용승인일...; 매물 price and count summary), pyeongs (number, name, supplyArea/exclusiveArea ㎡, roomCount, householdCount; name is the supply area) and buildings (동).",
  listing_stats: "매물 counts (dealCount, leaseDepositCount, leaseMonthlyCount, leaseShortTerm) and price ranges (원) of a complex. 월세 (rentMonthly..., rentShort...): Min is the 보증금 (LeaseMinPrice) and 월세 (MinPrice) of the cheapest 매물, Max of the dearest, so the 월세 of Min can be the higher one.",
  listings: "매물 of a complex, newest ranking first: {total, has_next, cursor, rows}. Each row has representativeArticleInfo (articleNumber, dongName, tradeType, priceInfo 원, floorInfo, spaceInfo ㎡, articleFeatureDescription, verificationInfo, brokerInfo) and the same 매물 from other 중개사, which make it long: brief: true for a list to read or compare. 중개보수 (brokerage fee) and 취득세 (tax) of one: naverland_article, not from memory. Pass cursor for the next page.",
  article: "One 매물 in full from its page: priceInfo (원, loan), detailInfo (articleDetailInfo: description, floor, direction, moveIn, verification; facilityInfo; spaceInfo; brokerInfo), plus maintenance_fee, agent_fee (중개보수) and tax (취득세 등).",
  trades: "실거래가 of one size (84: all of 전용 84㎡, newest first) or one 평형: list of {tradeDate, floor, dealPrice / deposit·monthlyRent (원), tradeCategory 중개/직거래, isDelete 취소}. The last year unless from is given. 역대 최고가 (record high): from: \"2006-01-01\", where: {\"order_by\": \"dealPrice desc 5\"}, and leave out rows with isDelete true.",
  prices: "시세 추이 of one 평형 from 한국부동산원 (kab), KB (kbstar) and 부동산뱅크 (neonet): weekly 매매·전세 시세 per source (원). by_date: true for rows (a file, a chart); each: \"year\" or \"month\" for many years in short; any length in one call.",
  price_now: "Latest 시세 of one 평형 per source (kab, kbstar, neonet): baseDate, dealPriceRange (ceiling/floor), dealAveragePrice, depositPriceRange, leaseAveragePrice, leasePerDealRate (원).",
  area_listings: "매물 near a place or in a map box, with conditions (any 매물 종류: 아파트, 오피스텔, 빌라, 원룸, 상가, 토지...). \"강남역 근처 오피스텔 월세 1천에 100 이하\" is one call: near: \"강남역\", kinds: [\"오피스텔\"], trade: [\"월세\"], deposit_max: 10000000, rent_max: 1000000, sort: \"PRICE_ASC\", brief: true. Do not go through the complexes one by one. Answers {total, has_next, cursor, rows} with the same row shape as naverland_listings (brief: true for a list to read). Pass cursor for the next page.",
  redevelopment: "A 재개발 구역: info (name, address, totalHouseholdNumber, businessStep, 건폐율·용적률), listing_stats and the first page of its 매물.",
  realtors: "중개사 with 매물 in a complex: realtorName, representativeName, address, phone, and articleCount, the 매물 the office has in all complexes together (not in this one).",
};

export const naverland: ConnectorModule = {
  tools: Object.fromEntries(Object.keys(handlers).map((k) => [k, {
    description: `${DESCRIPTIONS[k]!} Sent from the user's fin.land.naver.com tab in Chrome (their Naver sign-in).`,
    input: INPUTS[k]!, effect: "read" as const, handler: handlers[k]!,
  }])),
};
