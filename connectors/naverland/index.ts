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

const API = "/front-api/v1";
const TRADE = ["A1", "B1", "B2", "B3"];
const CP = ["kab", "kbstar", "neonet"];
const today = (): string => new Date().toISOString().slice(0, 10);
const yearAgo = (): string => { const d = new Date(); d.setFullYear(d.getFullYear() - 1); return d.toISOString().slice(0, 10); };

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
  if (!env.ok || !Array.isArray(env.data) || env.data.length === 0) return undefined;
  const asked = askedSize(typesOf(env.data as Array<Record<string, unknown>>), n, "pyeong");
  return asked.kind === "type" ? undefined : asked.kind === "size" ? asked.types : bad([asked.error]);
}
const nothing = (env: Envelope): boolean => env.ok && Array.isArray(env.data) && env.data.length === 0;

/** An answer for one type; when it has none and the number is a size, that size's type with the most households. */
async function forSize(ctx: ConnectorContext, a: { complex: number; pyeong: number }, ask: (pyeong: number) => Promise<Envelope>): Promise<Envelope> {
  const env = await ask(a.pyeong);
  if (!nothing(env)) return env;
  const types = await sizeOf(ctx, a.complex, a.pyeong);
  if (types === undefined || isEnv(types)) return types ?? env;
  const again = await ask(Number(types[0]!.id));
  return again.ok ? { ...again, note: sizeNote(a.pyeong, "pyeong", types.slice(0, 1), types) } : again;
}

const COMPLEX = { type: "integer", required: true, description: "complexNumber (from naverland_search)" } as const;
const PYEONG = { type: "integer", required: true, description: "A size people say, its exclusive area (84 = 전용 84㎡), or one type's number from naverland_complex (pyeongs[].number)" } as const;
const TYPE = { type: "string", description: "realEstateType of the complex (A01 아파트, A04 재건축, A02 오피스텔...); omitted: read from the complex" } as const;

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
    trade: { type: "array", items: { type: "string", enum: TRADE }, default: [], description: "tradeTypes; empty: all" },
    pyeong: { type: "array", items: { type: "integer" }, default: [], description: "Sizes people say (84 = 전용 84㎡) or 평형 numbers; empty: all" },
    dong: { type: "array", items: { type: "integer" }, default: [], description: "dongNumbers (from naverland_complex buildings); empty: all" },
    sort: { type: "string", default: "RANKING_DESC", enum: ["RANKING_DESC", "DATE_DESC", "PRICE_ASC", "PRICE_DESC", "SPACE_DESC"], description: "articleSortType" },
    size: { type: "integer", default: 30, description: "1 to 30: the site refuses more. Next page: cursor" },
    cursor: { type: "string", description: "The previous answer's cursor, for the next page" },
  },
  article: { article: { type: "string", required: true, description: "articleNumber (from naverland_listings)" } },
  trades: {
    complex: COMPLEX, pyeong: PYEONG,
    trade: { type: "string", default: "A1", enum: TRADE.slice(0, 3), description: "A1 매매, B1 전세, B2 월세" },
    from: { type: "string", description: "YYYY-MM-DD; default a year ago" },
    to: { type: "string", description: "YYYY-MM-DD; default today" },
    type: TYPE,
  },
  prices: { complex: COMPLEX, pyeong: PYEONG, from: { type: "string", description: "YYYY-MM-DD; default a year ago" }, to: { type: "string", description: "YYYY-MM-DD; default today" }, type: TYPE },
  price_now: { complex: COMPLEX, pyeong: PYEONG, type: TYPE },
  area_listings: {
    left: { type: "number", required: true, description: "West longitude" }, right: { type: "number", required: true, description: "East longitude" },
    top: { type: "number", required: true, description: "North latitude" }, bottom: { type: "number", required: true, description: "South latitude" },
    trade: { type: "array", items: { type: "string", enum: TRADE }, default: ["A1", "B1"], description: "tradeTypes" },
    kinds: { type: "array", items: { type: "string" }, default: ["A01", "A04", "B01"], description: "realEstateTypes, e.g. C02 빌라, A02 오피스텔, C01 원룸, D02 상가, E01 토지" },
    zoom: { type: "number", default: 16, description: "Map precision the site sends (zoom level)" },
    sort: { type: "string", default: "RANKING_DESC", enum: ["RANKING_DESC", "DATE_DESC", "PRICE_ASC", "PRICE_DESC", "SPACE_DESC"], description: "articleSortType" },
    size: { type: "integer", default: 30, description: "1 to 30: the site refuses more. Next page: cursor" },
    cursor: { type: "string", description: "The previous answer's cursor, for the next page" },
  },
  redevelopment: {
    area: { type: "integer", required: true, description: "redevelopmentAreaNumber (naverland_search kind redevelopmentAreas)" },
    size: { type: "integer", default: 30, description: "매물 per page, 1 to 50" },
  },
  realtors: { complex: COMPLEX, page: { type: "integer", default: 0, description: "From 0" }, size: { type: "integer", default: 20, description: "1 to 50" } },
};

function args<T>(name: string, a: Record<string, unknown>): T | Envelope {
  const v = validateInput(INPUTS[name]!, a);
  return v.ok ? v.value as T : bad(v.errors);
}
const isEnv = (v: unknown): v is Envelope => isRecord(v) && typeof v.ok === "boolean";
const sizeOk = (n: number): boolean => n >= 1 && n <= 50;
/** The listing addresses refuse 31 and more (HTTP 400, checked 2026-12-26). */
const listSizeOk = (n: number): boolean => n >= 1 && n <= 30;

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
    const env = await find(a.keyword);
    if (a.kind !== "complexes" || !none(env)) return env;
    // Its names leave the word out: 은마아파트 finds nothing, 은마 does.
    const bare = a.keyword.replace(/\s*아파트\s*$/, "").trim();
    const again = bare.length >= 2 && bare !== a.keyword.trim() ? await find(bare) : env;
    const add = (e: Envelope, note: string): Envelope => ({ ...e, note: [e.note, note].filter(Boolean).join("; ") });
    if (!again.ok) return env;
    return none(again) ? add(env, "no complex has this name here: try a part of the name, or its 동 before it (대치동 은마); kbland_search knows other spellings")
      : add(again, `nothing for "${a.keyword}": searched "${bare}" (the names here leave 아파트 out)`);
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
    return { ...summary, ...(spoken ? { note: spoken.note } : {}), data: { ...(spoken ? { sizes: spoken.sizes } : {}), summary: summary.data, pyeongs: shown, buildings: buildings.ok ? (Array.isArray(buildings.data) ? (buildings.data as Array<Record<string, unknown>>).map(({ coordinates: _c, ...rest }) => rest) : buildings.data) : { error: buildings.error } } };
  },
  async listing_stats(raw, ctx) {
    const a = args<{ complex: number }>("listing_stats", raw); if (isEnv(a)) return a;
    return call(ctx, "/complex/article/stats", { query: [["complexNumber", String(a.complex)]] });
  },
  async listings(raw, ctx) {
    const a = args<{ complex: number; trade: string[]; pyeong: number[]; dong: number[]; sort: string; size: number; cursor?: string }>("listings", raw); if (isEnv(a)) return a;
    if (!listSizeOk(a.size)) return bad([`size is 1 to 30 (got ${a.size}); nothing was sent.`]);
    const cur = readCursor(a.cursor); if (isEnv(cur)) return cur;
    const ask = (pyeongTypes: number[]): Promise<Envelope> => call(ctx, "/complex/article/list", { body: { size: a.size, complexNumber: a.complex, tradeTypes: a.trade, pyeongTypes, dongNumbers: a.dong, userChannelType: "PC", articleSortType: a.sort, ...cur } });
    const env = await ask(a.pyeong);
    if (!env.ok || !isRecord(env.data)) return env;
    if (a.pyeong.length > 0 && Number(env.data.totalCount) === 0) {
      const ids: number[] = [], notes: string[] = [];
      for (const n of a.pyeong) {
        const types = await sizeOf(ctx, a.complex, n);
        if (types !== undefined && isEnv(types)) return types;
        ids.push(...(types?.map((t) => Number(t.id)) ?? [n]));
        if (types !== undefined) notes.push(sizeNote(n, "pyeong", types, types));
      }
      if (notes.length > 0) {
        const again = await ask(ids);
        return again.ok && isRecord(again.data) ? { ...again, data: page(again.data), note: `${notes.join("; ")}. For the next page give those numbers with the cursor` } : again;
      }
    }
    return { ...env, data: page(env.data) };
  },
  async article(raw, ctx) {
    const a = args<{ article: string }>("article", raw); if (isEnv(a)) return a;
    if (!/^\d+$/.test(a.article)) return bad(["article is the articleNumber, digits only; nothing was sent."]);
    const page = await ctx.siteFetch({ method: "GET", path: `/articles/${a.article}` });
    if (!page.ok) return page;
    const html = typeof page.data === "string" ? page.data : "";
    const info = articleFromPage(html);
    if (info === undefined) return { ...page, ok: false, cause: "upstream_error", error: "naverland: the article page carried no 매물 data (removed 매물, or the page changed)." };
    const q: Q = [["articleNumber", a.article]];
    const extra: Record<string, unknown> = {};
    for (const [k, p] of [["maintenance_fee", "/article/maintenanceFee"], ["agent_fee", "/article/agentFee"], ["tax", "/article/tax"]] as const) {
      const e = await call(ctx, p, { query: q }); extra[k] = e.ok ? e.data : { error: e.error };
    }
    return { ...page, data: { ...info, ...extra } };
  },
  async trades(raw, ctx) {
    const a = args<{ complex: number; pyeong: number; trade: string; from?: string; to?: string; type?: string }>("trades", raw); if (isEnv(a)) return a;
    const type = a.type ?? await complexType(ctx, a.complex); if (isEnv(type)) return type;
    const ask = (pyeong: number): Promise<Envelope> => call(ctx, "/complex/pyeong/realPrice/list", { query: [["complexNumber", String(a.complex)], ["pyeongTypeNumber", String(pyeong)], ["startDate", a.from ?? yearAgo()], ["endDate", a.to ?? today()], ["tradeType", a.trade], ["realEstateType", type]] });
    const env = await ask(a.pyeong);
    if (!nothing(env)) return env;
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
    const a = args<{ complex: number; pyeong: number; from?: string; to?: string; type?: string }>("prices", raw); if (isEnv(a)) return a;
    const type = a.type ?? await complexType(ctx, a.complex); if (isEnv(type)) return type;
    return forSize(ctx, a, (pyeong) => call(ctx, "/complex/marketPrice/list", { query: [["complexNumber", String(a.complex)], ["pyeongTypeNumber", String(pyeong)], ["realEstateType", type], ["startDate", a.from ?? yearAgo()], ["endDate", a.to ?? today()], ...CP.map((c): [string, string] => ["cpList[]", c])] }));
  },
  async price_now(raw, ctx) {
    const a = args<{ complex: number; pyeong: number; type?: string }>("price_now", raw); if (isEnv(a)) return a;
    const type = a.type ?? await complexType(ctx, a.complex); if (isEnv(type)) return type;
    return forSize(ctx, a, (pyeong) => call(ctx, "/complex/marketPrice/recent", { query: [["complexNumber", String(a.complex)], ["pyeongTypeNumber", String(pyeong)], ["realEstateType", type], ...CP.map((c): [string, string] => ["cpList[]", c])] }));
  },
  async area_listings(raw, ctx) {
    const a = args<{ left: number; right: number; top: number; bottom: number; trade: string[]; kinds: string[]; zoom: number; sort: string; size: number; cursor?: string }>("area_listings", raw); if (isEnv(a)) return a;
    if (a.left >= a.right || a.bottom >= a.top) return bad(["the box needs left < right and bottom < top; nothing was sent."]);
    if (!listSizeOk(a.size)) return bad([`size is 1 to 30 (got ${a.size}); nothing was sent.`]);
    const cur = readCursor(a.cursor); if (isEnv(cur)) return cur;
    const env = await call(ctx, "/article/boundedArticles", { body: {
      filter: { tradeTypes: a.trade, realEstateTypes: a.kinds, roomCount: [], bathRoomCount: [], optionTypes: [], oneRoomShapeTypes: [], moveInTypes: [], filtersExclusiveSpace: false, floorTypes: [], directionTypes: [], hasArticlePhoto: false, isAuthorizedByOwner: false, parkingTypes: [], entranceTypes: [], hasArticle: false },
      boundingBox: { left: a.left, right: a.right, top: a.top, bottom: a.bottom }, precision: a.zoom, userChannelType: "PC",
      articlePagingRequest: { size: a.size, articleSortType: a.sort, ...cur },
    } });
    if (!env.ok || !isRecord(env.data)) return env;
    return { ...env, data: page(env.data) };
  },
  async redevelopment(raw, ctx) {
    const a = args<{ area: number; size: number }>("redevelopment", raw); if (isEnv(a)) return a;
    if (!sizeOk(a.size)) return bad([`size is 1 to 50 (got ${a.size}); nothing was sent.`]);
    const q: Q = [["redevelopmentAreaNumber", String(a.area)]];
    const info = await call(ctx, "/complex/redevelopment", { query: q }); if (!info.ok) return info;
    const stats = await call(ctx, "/complex/redevelopmentArea/articleStats", { query: q });
    const list = await call(ctx, "/complex/redevelopmentArea/articleList", { body: { size: a.size, redevelopmentAreaNumber: a.area, tradeTypes: [], userChannelType: "PC", articleSortType: "RANKING_DESC", lastInfo: [] } });
    return { ...info, data: { info: info.data, listing_stats: stats.ok ? stats.data : { error: stats.error }, listings: list.ok ? list.data : { error: list.error } } };
  },
  async realtors(raw, ctx) {
    const a = args<{ complex: number; page: number; size: number }>("realtors", raw); if (isEnv(a)) return a;
    if (!sizeOk(a.size)) return bad([`size is 1 to 50 (got ${a.size}); nothing was sent.`]);
    return call(ctx, "/realtor/list", { query: [["complexNumber", String(a.complex)], ["orderType", "ARTICLE_COUNT_ORDER_DESC"], ["pageSize", String(a.size)], ["pageNumber", String(a.page)]] });
  },
};

const DESCRIPTIONS: Record<string, string> = {
  search: "Search 네이버페이 부동산: complexes (complexNumber, complexName, type, legalDivisionName/Number, coordinates), or legalDivisions, subwayStations, elementarySchool, redevelopmentAreas (redevelopmentAreaNumber), presales. {hasNextPage, totalCount, list}.",
  complex: "One complex: sizes (each size people say, such as 전용 84㎡, with its pyeong numbers), summary (complexInfo: name, type, buildingCount, totalHouseholdNumber, address, 사용승인일...; 매물 price and count summary), pyeongs (number, name, supplyArea/exclusiveArea ㎡, roomCount, householdCount; name is the supply area) and buildings (동).",
  listing_stats: "매물 counts (dealCount, leaseDepositCount, leaseMonthlyCount, leaseShortTerm) and price ranges (원) of a complex.",
  listings: "매물 of a complex, newest ranking first: {total, has_next, cursor, rows}. Each row has representativeArticleInfo (articleNumber, dongName, tradeType, priceInfo 원, floorInfo, spaceInfo ㎡, articleFeatureDescription, verificationInfo, brokerInfo) and the same 매물 from other 중개사. Pass cursor for the next page.",
  article: "One 매물 in full from its page: priceInfo (원, loan), detailInfo (articleDetailInfo: description, floor, direction, moveIn, verification; facilityInfo; spaceInfo; brokerInfo), plus maintenance_fee, agent_fee (중개보수) and tax (취득세 등).",
  trades: "실거래가 of one size (84: all of 전용 84㎡, newest first) or one 평형: list of {tradeDate, floor, dealPrice / deposit·monthlyRent (원), tradeCategory 중개/직거래, isDelete 취소}.",
  prices: "시세 추이 of one 평형 from 한국부동산원 (kab), KB (kbstar) and 부동산뱅크 (neonet): weekly 매매·전세 시세 per source (원).",
  price_now: "Latest 시세 of one 평형 per source (kab, kbstar, neonet): baseDate, dealPriceRange (ceiling/floor), dealAveragePrice, depositPriceRange, leaseAveragePrice, leasePerDealRate (원).",
  area_listings: "매물 in a map box (any 매물 종류: 아파트, 오피스텔, 빌라, 원룸, 상가, 토지...): {total, has_next, cursor, rows} with the same row shape as naverland_listings. Pass cursor for the next page.",
  redevelopment: "A 재개발 구역: info (name, address, totalHouseholdNumber, businessStep, 건폐율·용적률), listing_stats and the first page of its 매물.",
  realtors: "중개사 working in a complex, most 매물 first: realtorName, representativeName, address, phone, 매물 counts.",
};

export const naverland: ConnectorModule = {
  tools: Object.fromEntries(Object.keys(handlers).map((k) => [k, {
    description: `${DESCRIPTIONS[k]!} Sent from the user's fin.land.naver.com tab in Chrome (their Naver sign-in).`,
    input: INPUTS[k]!, effect: "read" as const, handler: handlers[k]!,
  }])),
};
