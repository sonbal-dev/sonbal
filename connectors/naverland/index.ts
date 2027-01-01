// 네이버페이 부동산 (fin.land.naver.com): every tool is sent from a tab of the user's own Chrome on the site (the
// connector's session block; design 2026-12-18-naverland), so the user's Naver sign-in and cookies apply. The site's
// pages read /front-api/v1/...; the shapes below were confirmed in a signed-in Chrome on 2026-12-18/19. Answers are
// {isSuccess, detailCode, message, result}; tools return `result`. A 매물's own page has no JSON address: its data is
// in the page's React Query state (self.__next_f), read from there.
import { eachTradeOnce, twiceNote, areasNote, askedSize, bySpokenSize, exactAreas, SIZES_FROM, sizeNote, type SizeType } from "../../src/connectors/korean-sizes.js";
import { newTown, townSaid, fullName, formerlySaid, REGIONS, regionsNamed } from "../datagokr-regions.js";
import { todaysPlace } from "../datagokr-dong.js";
import { districtCode, rightsNote, rightsSold } from "../ministry-deals.js";
import { mapOffers, mapSight, mapSpelling, mapSpot, mapStation } from "../../src/connectors/map-spot.js";
import { byFewerWords, fewerSaid, isTheComplex, numberFirst, veryNameFirst } from "../../src/connectors/korean-names.js";
import type { ConnectorContext, ConnectorModule } from "../../src/connectors/api.js";
import { validateInput } from "../../src/connectors/input.js";
import type { InputField } from "../../src/connectors/schema.js";
import type { Envelope } from "../../src/core/types.js";
import { dayOfMonth } from "../../src/connectors/dated.js";
import { isRecord } from "../../src/core/util.js";
import { withAmounts, wonInWords } from "../../src/core/amounts.js";

const API = "/front-api/v1";
const TRADE = ["A1", "B1", "B2", "B3"];
const CP = ["kab", "kbstar", "neonet"];
const TRADE_WORDS = { 매매: "A1", 전세: "B1", 월세: "B2", 단기임대: "B3", 단기: "B3" };
/** The site's own numbers (its script's table): E01 was taken for 토지 here once and found 숙박. */
/** Codes of the site's own filters (its JS, 2026-12-29), each seen to take effect. */
const FLOOR_WORDS = { "1층": "FLF01", 저층: "FLF02", 중층: "FLF03", 고층: "FLF04", 탑층: "FLF05", 지하층: "FLF06" };
const ENTRANCE_WORDS = { 계단식: "10", 계단: "10", 복도식: "20", 복도: "20", 복합식: "30" };
const OPTION_WORDS = { 엘리베이터: "OPF01", 주차: "OPF02", 주차가능: "OPF02", 보안시설: "OPF03", 풀옵션: "OPF04", 에어컨: "OPF05", 테라스: "OPF06", 베란다: "OPF07", 마당: "OPF08", 복층: "OPF09" };
/** 사업단계 as the site names it; 관리처분인가 also stands as 관리처분계획인가. */
const STEPS = ["기본계획수립", "구역지정", "추진위승인", "조합설립인가", "사업시행인가", "관리처분인가", "이주및철거", "착공및분양", "준공"];
const STEP_WORDS = { 관리처분계획인가: "관리처분인가", 관리처분: "관리처분인가", 조합설립: "조합설립인가", 사업시행: "사업시행인가", 추진위: "추진위승인", 이주: "이주및철거", 철거: "이주및철거", 착공: "착공및분양", 정비구역지정: "구역지정" };
const STEP_READ = 480;
const DIRECTION_WORDS = { 남향: "SS", 남동향: "ES", 남서향: "WS", 동향: "EE", 서향: "WW", 북향: "NN", 북동향: "EN", 북서향: "WN" };
const KIND_WORDS = {
  아파트: "A01", 오피스텔: "A02", 재건축: "A04", 도시형생활주택: "A07", 분양권: "B01", 아파트분양권: "B01", 오피스텔분양권: "B02",
  원룸: "C01", 투룸: "C01", 빌라: "C02", "빌라/연립": "C02", 연립: "C02", 다세대: "C02", 단독: "C03", 단독주택: "C03", 다가구: "C03", "단독·다가구": "C03", "단독/다가구": "C03", 전원주택: "C04", 한옥: "C06",
  사무실: "D01", 오피스: "D01", 상가: "D02", 건물: "D03", 빌딩: "D03", 상가건물: "D04", 상가주택: "D05",
  숙박: "E01", 펜션: "E01", 공장: "E02", 창고: "E02", 토지: "E03", 땅: "E03", 임야: "E03", 지식산업센터: "E04", 재개발: "F01", 고시원: "G01",
};
const KINDS = [...new Set([...Object.values(KIND_WORDS), "A05", "A06", "Z00"])];
/** 빌라 as the site's map asks for it: 연립, 다세대 and 도시형 that stand as complexes have numbers of their own, near half of them all. */
/**
 * Kinds sold by their land: most have no 전용면적, and asked for by it 2 of 56 houses, 38 of 384 전원주택 and none of 348 plots
 * came (양평, 2026-12-29). Without the switch the site goes by the area it shows first, the 대지면적.
 */
const BY_LAND = new Set(["C03", "C04", "C06", "D03", "D05", "E02", "E03", "F01"]);
const VILLA = ["C02", "A05", "A06", "A07"];
const SORT = {
  type: "string", default: "RANKING_DESC", enum: ["RANKING_DESC", "DATE_DESC", "PRICE_ASC", "PRICE_DESC", "SPACE_DESC"], description: "RANKING_DESC the site's own, DATE_DESC newest, PRICE_ASC cheapest, PRICE_DESC dearest, SPACE_DESC largest",
  words: { 최신순: "DATE_DESC", newest: "DATE_DESC", latest: "DATE_DESC", 낮은가격순: "PRICE_ASC", cheapest: "PRICE_ASC", 높은가격순: "PRICE_DESC", 면적순: "SPACE_DESC" },
} as const;
/** The site's days are Korea's: at 8 in the morning there, UTC still has the day before. */
const korea = (years = 0): string => { const d = new Date(Date.now() + 9 * 3600_000); d.setUTCFullYear(d.getUTCFullYear() + years); return d.toISOString().slice(0, 10); };
const today = (): string => korea();
const yearAgo = (): string => korea(-1);

/** The site itself opens only the map for such a number (seen 2026-12-29 on six of them). */
const NO_PAGE = "A 빌라 or 연립 (type A05, A06, A07) goes with naverland_villa({complex: <its complexNumber>}), which has its sizes and every 매매, 전세 and 월세; the other tools of a complex know none of it. 매물 of 빌라: naverland_area_listings({near: \"<동>\", kinds: [\"빌라\"]})";
const villasSaid = (env: Envelope): Envelope => {
  const list = env.ok && isRecord(env.data) && Array.isArray(env.data.list) ? env.data.list.filter(isRecord) : [];
  return list.some((r) => ["A05", "A06", "A07"].includes(String(r.type))) ? { ...env, note: [env.note, NO_PAGE].filter(Boolean).join("; ") } : env;
};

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
  if (isRecord(d) && d.isSuccess === true) return { ...bad([`네이버 부동산 has nothing under ${JSON.stringify(o.body ?? Object.fromEntries(o.query ?? [])).slice(0, 200)}: check the number (naverland_search finds a complex's complexNumber). ${NO_PAGE}`]), ...(env.endpoint !== undefined ? { endpoint: env.endpoint } : {}) };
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

/** A change of the average asking price in one week that prices alone do not make. */
const LEAP = 0.08;
/** Naver has these statistics for each 구 of 성남시, and an empty answer for the 시. */
const byGu = (city: string, gus: string[], tool: string): Envelope => ({ ...bad([`Naver has this for each 구 of ${city}, not for the 시 as a whole.`]), next_steps: gus.map((g) => `${tool}({"region": "${g}"})`) });

/** Naver's figure is the law's formula without 지방세법 제110조 제3항 (checked to the 원 on 2026-12-30), so it is too high for a home whose 공시가격 jumped. */
const CAP = "Naver leaves out the limit of 지방세법 제110조 제3항 (the 재산세 base rises by at most 5% of this year's a year), so where the 공시가격 rose by more than about 5% since last year the 재산세 really due is lower than this";
/** The parts of the 보유세 as people name them: 재산세 with 지방교육세 and 도시지역분, 종합부동산세 with 농어촌특별세. */
const taxOf = (v: unknown): Record<string, unknown> => {
  const r = isRecord(v) ? v : {}, own = isRecord(r.propertyTax) ? r.propertyTax : {}, whole = isRecord(r.totalRealEstateTax) ? r.totalRealEstateTax : {}, n = (x: unknown): number => Number(x) || 0;
  const property = n(own.propertyTax) + n(own.localEducationTax) + n(own.urbanAreaSegmentTax), estate = n(whole.totalRealEstateTax) + n(whole.ruralSpecialTax);
  return { 재산세: property, 종합부동산세: estate, 보유세: property + estate };
};

/** The provinces as the site writes them: 강원특별자치도 원주시 반곡동, the name on every official paper, was "no place". A short name counts only before a 시 or 군: 경남 아너스빌 is a complex. */
const PROVINCES: ReadonlyArray<[RegExp, string]> = [
  [/^강원특별자치도(?=\s|$)|^강원(?=\s+[가-힣]+[시군](?:\s|$))/, "강원도"], [/^(?:전북특별자치도|전라북도)(?=\s|$)|^전북(?=\s+[가-힣]+[시군](?:\s|$))/, "전북도"], [/^제주특별자치도(?=\s|$)|^제주(?=\s+[가-힣]+시(?:\s|$))/, "제주도"],
  [/^(?:전라남도|전남광주통합특별시)(?=\s|$)|^전남(?=\s+[가-힣]+[시군](?:\s|$))/, "전남광주시"], [/^충북(?=\s+[가-힣]+[시군](?:\s|$))/, "충청북도"], [/^충남(?=\s+[가-힣]+[시군](?:\s|$))/, "충청남도"],
  [/^경북(?=\s+[가-힣]+[시군](?:\s|$))/, "경상북도"], [/^경남(?=\s+[가-힣]+[시군](?:\s|$))/, "경상남도"],
];
const asNamed = (said: string): string => { const of = PROVINCES.find(([re]) => re.test(said)); return of === undefined ? said : said.replace(of[0], of[1]); };
/** A region by name with its 법정동 number, from a 시·도 to a 동. */
async function divisionOf(ctx: ConnectorContext, asked: string): Promise<{ name: string; number: string; gus?: string[] } | Envelope> {
  const said = await todaysPlace(ctx, asked);
  const given = said.trim().replace(/(?:특별시|광역시|특별자치시)$/, "시"), old = formerlySaid(given), word = asNamed(given);
  if (old !== undefined) return { ok: false, cause: "bad_request", error: old.error, next_steps: [`Call again with region: ${old.now.map((n) => `"${n}"`).join(", then ")}.`] };
  const town = newTown(said);
  if (town !== undefined) return town.length === 1 ? divisionOf(ctx, town[0]!) : { ...bad([townSaid(said.trim(), town)]), next_steps: town.map((d) => `region: "${d}"`) };
  // 광주광역시 was answered with the 광주시 of 경기도, told as its own.
  const metro = said.trim().replace(/\s+/g, " ");
  if (metro === "광주시") return { ...bad(["광주시 is two places: the 광역시 (now five 구 of 전남광주통합특별시) and the 광주시 in 경기도. Say which."]), next_steps: ['region: "광주광역시"', 'region: "경기도 광주시"'] };
  if (/^광주(?:광역시)?$/.test(metro)) return { name: "광주광역시", number: "1200000000", gus: ["동구", "서구", "남구", "북구", "광산구"].map((g) => `전남광주시 ${g}`) };
  const words = word.split(/\s+/), last = words.at(-1)!, find = async (keyword: string): Promise<Array<{ name: string; number: string }> | Envelope> => {
    const env = await call(ctx, "/search/autocomplete/legalDivisions", { query: [["keyword", keyword], ["page", "0"]] });
    return !env.ok ? env : (isRecord(env.data) && Array.isArray(env.data.list) ? env.data.list.filter(isRecord) : []).map((r) => ({ name: String(r.legalDivisionName), number: String(r.legalDivisionNumber) }));
  };
  let found = await find(word); if (isEnv(found)) return found;
  const others = words.slice(0, -1).map((w) => w.replace(/(?:(?:특별자치|특별|광역)?시|특별자치도|도)$/, ""));   // Naver writes 인천시 for 인천광역시
  if (found.length === 0 && words.length > 1) { found = await find(last); if (isEnv(found)) return found; found = found.filter((f) => others.every((w) => f.name.includes(w))); }
  // The search has no 시·도 and no 시 of several 구, only what is in them: 서울 is 11, 성남시 is 4113.
  const bare = (w: string): string => w.replace(/(?:시|도)$/, "");
  for (const f of words.length === 1 && !/[동구군읍면]$/.test(last) ? found : []) {
    const t = f.name.split(" ");
    if (bare(t[0]!) === bare(last)) return { name: t[0]!, number: `${f.number.slice(0, 2)}00000000` };
  }
  const city = found.find((f) => { const t = f.name.split(" "); return /시$/.test(t[1] ?? "") && /구$/.test(t[2] ?? "") && bare(t[1]!) === bare(last) && others.every((w) => f.name.includes(w)); });
  if (city !== undefined) return { name: city.name.split(" ").slice(0, 2).join(" "), number: `${city.number.slice(0, 4)}000000`, gus: [...new Set(found.map((f) => f.name.split(" ").slice(0, 3).join(" ")).filter((n) => /구$/.test(n)))] };
  // 강남 is the 구, 반포 the 동: the whole name first, then the name with its ending.
  const ends = ["", "시", "도", "구", "군", "동", "읍", "면"].map((e) => (found as Array<{ name: string; number: string }>).filter((f) => ` ${f.name}`.endsWith(` ${last}${e}`))).find((l) => l.length > 0) ?? [];
  if (ends.length === 1) return ends[0]!;
  if (ends.length > 1) return { ...bad([`${said} is the name of ${ends.length} places or more: ${ends.map((f) => f.name).join(", ")}. Give region as one of these.`]), next_steps: ends.slice(0, 3).map((f) => `region: "${f.name}"`) };
  const full = fullName(said); if (full !== undefined) return divisionOf(ctx, full);
  return bad([`Naver knows no 동, 구, 군 or 시 named "${said}"${found.length > 0 ? `; near it: ${found.slice(0, 4).map((f) => f.name).join(", ")}` : ""}.`]);
}

/** The 구 of 부산 in the order of the city's list, whose code for the first is 263. */
const BUSAN_GU = ["중구", "서구", "동구", "영도구", "부산진구", "동래구", "남구", "북구", "해운대구", "사하구", "금정구", "강서구", "연제구", "수영구", "사상구", "기장군"];
/** 해운대구 on 2026-12-31: three of the five 구역 at Naver were a stage behind this list or had none (우동3, 반여4, 재송2). */
const busanList = (gus: string[]): string => {
  const i = gus.length === 1 ? BUSAN_GU.indexOf(gus[0]!) : -1, at = (no: number): string => `https://dynamice.busan.go.kr/view.do?no=${no}${i < 0 ? "" : `&sigun_gbn_id=CMCD_${String(263 + i).padStart(13, "0")}`}&pageIndex=1`;
  return `for 부산 the city's own list is newer and has more of them (우동3 has its 관리처분인가 there): 재개발 read_url({"url": "${at(273)}"}), 재건축 "${at(274)}"; ten a page (pageIndex=2 the next), &sw=<name> finds one`;
};

/** 부평구 on 2026-12-31: 산곡6, 산곡 and 부개5 of its 14 at Naver were a stage behind the city's list, and 부개4 and 부평4, being built, were not there. */
const INCHEON_GU: Record<string, number> = { 제물포구: 152, 미추홀구: 154, 연수구: 155, 남동구: 156, 부평구: 157, 계양구: 158, 서해구: 159, 강화군: 268, 검단구: 271, 영종구: 272 };
const INCHEON_STEP: Record<string, number> = { 조합설립인가: 29, 사업시행인가: 30, 관리처분인가: 31, 이주및철거: 31, 착공및분양: 32 };
const incheonList = (gus: string[], step?: string): string => {
  const code = (n: number): string => `CMCD_${String(n).padStart(13, "0")}`, gu = gus.length === 1 ? INCHEON_GU[gus[0]!] : undefined, at = step === undefined ? undefined : INCHEON_STEP[step];
  return `for 인천 the city's own list is newer and has more of them (산곡6 is being built there): read_url({"url": "https://renewal.incheon.go.kr/ires/program/0000-0011-0025/program/business/search.do?${gu === undefined ? "" : `sigun_gbn_id=${code(gu)}&`}${at === undefined ? "" : `busi_proc_step=${code(at)}&`}page=1", "table": "사업진행단계"}); ten a page (page=2 the next), 번호 counts down to 1`;
};

/** The site answers a number that is no complex with 0 매물, which reads as "nothing on the market there": then the number itself is asked about. */
async function orNoComplex(ctx: ConnectorContext, complex: number, env: Envelope, none: boolean): Promise<Envelope> {
  if (!env.ok || !none) return env;
  const type = await complexType(ctx, complex);
  return isEnv(type) && String(type.error).includes("has nothing under") ? type : env;   // any other failure says nothing about the number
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
/**
 * The types of a size, looked up before anything is asked of it. Asked as a type number first, "23" cost a request for
 * nothing in each call, and the site takes one in 2 s and 20 a minute (four of 34 in one question of 2026-12-31).
 * Smaller numbers are mostly types; a failure here is left to the call itself.
 */
async function surelySize(ctx: ConnectorContext, complex: number, n: number): Promise<SizeType[] | undefined> {
  if (n < 15) return undefined;
  const types = await sizeOf(ctx, complex, n); return Array.isArray(types) && types.length > 0 ? types : undefined;
}
async function mixedUp(ctx: ConnectorContext, complex: number, n: number): Promise<string | undefined> {
  if (n < SIZES_FROM) return undefined;
  const env = await call(ctx, "/complex/pyeongList", { query: [["complexNumber", String(complex)]] });
  const types = env.ok && Array.isArray(env.data) ? typesOf(env.data as Array<Record<string, unknown>>) : [];
  const own = types.find((t) => Number(t.id) === n);
  // 해운대아이파크 has a type no. 84 and flats of 83 and 85 ㎡, none of 84: asked for 84 it gave the other type's prices, or none, without a word.
  const size = types.filter((t) => t !== own && Math.abs(t.exclusive - n) < 3);   // one of just this size was taken already (askedSize)
  if (own === undefined || size.length === 0 || Math.floor(own.exclusive) === n) return undefined;
  return `${n} was taken as the type of that number: ${own.name}, 전용 ${own.exclusive}㎡. If the size 전용 ${n}㎡ was meant, call again with pyeong ${size.sort((a, b) => b.households - a.households).slice(0, 8).map((t) => `${String(t.id)} (${t.name}, 전용 ${t.exclusive}㎡)`).join(", ")}`;
}
/**
 * What says more of a 분양권 than the site: on 2026-12-31 it lacked the sale of 2026-12-19 in 송도자이풍경채그라노블3단지 that
 * the ministry had, and five 단지 of it by size took an AI 166 s, the ministry's list of the whole 구 one call.
 */
function rightsSaid(ctx: ConnectorContext, env: Envelope): Envelope {
  const list = env.ok && isRecord(env.data) && Array.isArray(env.data.list) ? env.data.list.filter(isRecord) : [], right = list.find((r) => r.type === "B01");
  const gu = right === undefined ? undefined : /^(.*[시군구])\s/.exec(`${String(right.legalDivisionName ?? "").trim()} `.replace(/\s\S+[동읍면리가로]\s$/, " "))?.[1];
  if (gu === undefined || !ctx.usable("datagokr")) return env;
  return { ...env, note: [env.note, `type B01 is an apartment not registered yet, which trades as 분양권. Every such sale of the 구, all 단지 of it at once and newer than here: datagokr_home_deals({"region": "${gu}", "home": "presale_right"}), then the names you need`].filter(Boolean).join("; ") };
}
const noted = (env: Envelope, note: string | undefined): Envelope => (note === undefined || !env.ok ? env : { ...env, note: [env.note, note].filter(Boolean).join("; ") });
/** Beside 동탄역 the site had 4 of 29 without a loan; the texts of 11 said so (2026-12-29). */
const loansUnsaid = (a: { no_loan?: boolean }): string | undefined => (a.no_loan ? "no_loan finds only 매물 whose 중개사 ticked 융자금 없음; others say it in their text alone (융자 없음, 융무): the same call without no_loan and with where: {\"representativeArticleInfo.articleDetail.articleFeatureDescription\": \"~융\"} shows those that write of a loan" : undefined);
const nothing = (env: Envelope): boolean => env.ok && (Array.isArray(env.data) ? env.data.length === 0 : isRecord(env.data) && Object.keys(env.data).length === 0);

/** An answer for one type; when it has none and the number is a size, that size's type with the most households. */
async function forSize(ctx: ConnectorContext, a: { complex: number; pyeong: number }, ask: (pyeong: number) => Promise<Envelope>): Promise<Envelope> {
  const early = await surelySize(ctx, a.complex, a.pyeong);
  if (early !== undefined) { const env = await ask(Number(early[0]!.id)); return env.ok ? { ...env, note: sizeNote(a.pyeong, "pyeong", early.slice(0, 1), early) } : env; }
  const env = await ask(a.pyeong);
  if (!nothing(env)) return env.ok ? noted(env, await mixedUp(ctx, a.complex, a.pyeong)) : env;
  const types = await sizeOf(ctx, a.complex, a.pyeong);
  if (types === undefined) return noted(env, await mixedUp(ctx, a.complex, a.pyeong));
  if (isEnv(types)) return types;
  const again = await ask(Number(types[0]!.id));
  return again.ok ? { ...again, note: sizeNote(a.pyeong, "pyeong", types.slice(0, 1), types) } : again;
}

const COMPLEX = { type: "integer", required: true, description: "complexNumber (from naverland_search)" } as const;
const PYEONG = { type: "integer", required: true, description: "A size people say, its exclusive area (84 = 전용 84㎡), or one type's number from naverland_complex (pyeongs[].number); from 30 up a number that is both is read as the size" } as const;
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
    floor: { type: "array", items: { type: "string", enum: Object.values(FLOOR_WORDS) }, words: FLOOR_WORDS, default: [], description: "In words: 1층, 저층, 중층, 고층, 탑층; empty: any. 즉시입주 cannot be asked for in one complex: naverland_area_listings has move_in_now" },
    direction: { type: "array", items: { type: "string", enum: Object.values(DIRECTION_WORDS) }, words: DIRECTION_WORDS, default: [], description: "In words: 남향, 남동향, 남서향, 동향, 서향, 북향; empty: any" },
    sort: SORT,
    size: { type: "integer", default: 30, max: 120, description: "How many 매물, up to 120 (the site gives 30 at a time, 2 s each). Next page: cursor" },
    lines: { type: "boolean", description: "true: each 매물 in one short line (number, name, 동, price, size, floor, direction, year, 용도지역, 관리비, what the 중개사 wrote), over a hundred in one answer with size 120: for choosing or comparing among many" },
    brief: { type: "boolean", default: false, description: "true: each 매물 once, about 30 in one answer. Left out: the same 매물 as each other 중개사 posted it (how many and their price range stay) and picture addresses. For lists, comparisons and counts" },
    cursor: { type: "string", description: "The previous answer's cursor, for the next page" },
  },
  article: { article: { type: ["string", "integer"], required: true, description: "articleNumber (from naverland_listings)" },
    costs: { type: "boolean", default: true, description: "false: without maintenance_fee, agent_fee and tax, one request to the site (two for a 단독, 상가 or 건물, with its 건축물대장) instead of four or five (it takes 20 a minute): for comparing several 매물" } },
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
  loan_limit: {
    near: { type: "string", required: true, description: "Where the home is: a 구 or 동 by name (\"수원시 영통구\", \"인천 송도동\"), or a station or complex" },
    price: { type: "integer", description: "The KB시세 of the home in 원, which banks go by (the price paid when there is none): the most that can be borrowed is worked out from it. 5억 is 500000000" },
    kind: { type: "string", default: "APT", enum: ["APT", "OFFICETEL", "VILLA", "ETC"], words: { 아파트: "APT", 오피스텔: "OFFICETEL", 빌라: "VILLA", 연립: "VILLA", 다세대: "VILLA", 단독: "ETC", 다가구: "ETC", 재건축: "ETC" }, description: "아파트 APT, 오피스텔 OFFICETEL, 빌라 VILLA, anything else ETC" },
  },
  maintenance: { complex: COMPLEX, pyeong: PYEONG },
  home: {
    complex: { ...COMPLEX, description: "complexNumber of a complex or a 빌라 (from naverland_search)" },
    home: { type: "string", description: "The 동 and 호 of one home: \"102동 1503호\", or \"201호\" where there is one 동. Left out for a 빌라 of one 동: all of its homes" },
  },
  ranking: {
    region: { type: "string", description: "A 구, 군 or 시, or a whole 시·도 (강남구, 하남시, 서울, 경기도). Left out: all of Korea. A 시 of several 구 (성남시): the lists of its 구 put together" },
    by: { type: "string", default: "risen", enum: ["risen", "fallen", "traded"], words: { 상승: "risen", 오른: "risen", 하락: "fallen", 내린: "fallen", 거래량: "traded" }, description: "risen or fallen: how far the last trade is from the one before it; traded: the most trades" },
    months: { type: "integer", default: 3, enum: [1, 3, 6, 12], description: "The trades of so many months" },
    trade: { type: "string", default: "A1", enum: ["A1", "B1"], words: { 매매: "A1", 전세: "B1" }, description: "A1 매매, B1 전세" },
  },
  region_trend: {
    region: { type: "string", required: true, description: "A 동, 구, 군, 시 or 시·도 by name (반포동, 마포구, 서울), or \"전국\"" },
    years: { type: "integer", default: 1, enum: [1, 3, 5, 10], description: "How far back" },
    each: { type: "string", enum: ["week", "month"], description: "A row for each week, or for each month (its last week, the trades of all its weeks). Left out: week for one year, month for more" },
  },
  tax: { complex: COMPLEX, pyeong: PYEONG },
  around: { complex: { ...COMPLEX, description: "complexNumber of a complex or a 빌라 (from naverland_search, or of a 매물)" } },
  villa: { complex: { ...COMPLEX, description: "complexNumber of a 빌라, 연립 or 다세대 (type A05, A06, A07): from naverland_search, or of a 매물 of naverland_area_listings with kinds: [\"빌라\"]" },
    nearby: { type: "string", enum: ["A1", "B1", "B2"], words: { 매매: "A1", 전세: "B1", 월세: "B2" }, description: "Instead of this building's own: the newest trades of 빌라 near it, of about its size and age (매매, 전세 or 월세)" },
    area: { type: "number", description: "With nearby: the 전용면적 in ㎡ to compare; left out: the size most homes of the building have" },
    within_m: { type: "integer", default: 500, max: 2000, description: "With nearby: how far around, in metres" },
  },
  area_listings: {
    near: { type: "string", description: "A place by name instead of a box: a station (강남역), a 동 (대치동), an elementary school (대치초), a complex, any other place on Kakao Map or an address (코엑스, 여의도 한강공원; needs the Kakao key), or \"latitude,longitude\". 서울, a 광역시 or a 시 of several 구 (수원시) is searched whole in one call of 10 to 40 s, up to 30 매물" },
    within_m: { type: "integer", max: 8000, description: "With near: how far from it, in metres, at most 8000. Left out: a 동, 읍, 면, 구, 군 or 시 by name is that district itself, without its neighbours and whole, so give no within_m with a 시, 군 or 구; 1500 around a district named without 역 or 동 (잠실), 800 around a station, school or complex" },
    left: { type: "number", description: "Without near, a box: west longitude" }, right: { type: "number", description: "East longitude" },
    top: { type: "number", description: "North latitude" }, bottom: { type: "number", description: "South latitude" },
    ...MONEY,
    area_min: { type: "number", description: "전용면적 ㎡, at least; for 단독, 전원주택, 건물, 공장 and 토지 the 대지면적 (100평 = 330)" }, area_max: { type: "number", description: "The same, at most" },
    walk_max: { type: "integer", description: "Minutes on foot to a subway station, at most" },
    floor: { type: "array", items: { type: "string", enum: Object.values(FLOOR_WORDS) }, words: FLOOR_WORDS, default: [], description: "In words: 1층, 저층, 중층, 고층, 탑층, 지하층; empty: any" },
    direction: { type: "array", items: { type: "string", enum: Object.values(DIRECTION_WORDS) }, words: DIRECTION_WORDS, default: [], description: "In words: 남향, 남동향, 남서향, 동향, 서향, 북향, 북동향, 북서향; empty: any" },
    households_min: { type: "integer", description: "세대수 of the complex, at least (대단지: 1000)" },
    built_within: { type: "integer", description: "Built within this many years (신축: 5, which in 2026 is 2021 and later)" },
    built_over: { type: "integer", description: "Built at least this many years ago (구축: 20; 30 is the age for 재건축)" },
    parking_min: { type: "number", description: "주차대수 for each 세대 of the complex, at least: 1 or 1.5, the two the site knows (주차 넉넉한 단지: 1.5), as the 중개사 typed it. For complexes rather than 매물: kbland_area_complexes with parking_min, which has the true figure" },
    ev_charger: { type: "boolean", default: false, description: "true: only complexes with an 전기차 충전소" },
    entrance: { type: "array", items: { type: "string", enum: Object.values(ENTRANCE_WORDS) }, words: ENTRANCE_WORDS, default: [], description: "In words: 계단식, 복도식, 복합식; empty: any" },
    says: { type: "array", items: { type: "string" }, default: [], description: "Only 매물 whose 중개사 wrote one of these words, for what the site has no condition for: 연세 in 제주 is says: [\"연세\", \"년세\"], a pet says: [\"반려\", \"애완\", \"애견\"]. Give each way it is written; the words stand in said of each 매물 (\"애견 불가\" has the word too: read it). Reads up to 480 매물, up to a minute" },
    building_min: { type: "number", description: "연면적 of the building in ㎡, at least: \"200평 창고\" is kinds: [\"공장\"], building_min: 560, building_max: 760 (평 x 3.3), as area_min goes by the land of 공장, 창고, 건물 and 단독. Reads up to 480 매물 and keeps these, up to a minute" }, building_max: { type: "number", description: "The same, at most" },
    with_lease: { type: "boolean", default: false, description: "true, for 매매: each 매물 with the 보증금 and 월세 of the tenant it has now and the 수익률 from them (수익형 상가, 오피스텔, 월세 받는 건물), or its 전세 and the money needed beside it (세 안고; for 아파트 only with says: [\"안고\", \"세입자\"], and for 갭투자 first kbland_area_complexes with sort: \"gap\"), best yield first, then the least money. A list of the site never has them, so the page of each 매물 is read, 2 s each: the first 20 (size), best cut down by price or says first" },
    step: { type: "array", items: { type: "string", enum: STEPS }, words: STEP_WORDS, default: [], description: "재개발 구역's 매물 by 사업단계: 관리처분인가, 사업시행인가, 이주및철거... \"강북에서 관리처분인가 난 재개발 매물\" is one call: near: \"강북구\", within_m: 8000, step: [\"관리처분인가\"]; not one call for each 구역. kinds is then 재개발" },
    rooms_min: { type: "integer", max: 4, description: "방 수, at least (투룸 이상: 2; 4 is four and more). 매물 that do not say it are left out" },
    fee_max: { type: "integer", description: "관리비 a month in 원, at most (10만 = 100000)" },
    no_loan: { type: "boolean", default: false, description: "true: only 매물 said to have no 융자금. The 중개사 says so; the 등기부등본 proves it" },
    options: { type: "array", items: { type: "string", enum: Object.values(OPTION_WORDS) }, words: OPTION_WORDS, default: [], description: "In words: 엘리베이터, 주차, 보안시설, 풀옵션, 에어컨, 테라스, 베란다, 마당, 복층" },
    move_in_now: { type: "boolean", default: false, description: "true: only what can be moved into at once (즉시입주)" },
    trade: { type: "array", items: { type: "string", enum: TRADE }, words: TRADE_WORDS, default: ["A1", "B1"], description: "A1 매매, B1 전세, B2 월세, B3 단기임대" },
    kinds: { type: "array", items: { type: "string", enum: KINDS }, words: KIND_WORDS, default: ["A01", "A04", "B01"], description: "In words: 아파트, 오피스텔, 재건축, 분양권, 원룸, 빌라 (연립, 다세대, 도시형 too), 단독, 전원주택, 사무실, 상가, 건물, 상가주택, 공장, 창고, 토지, 지식산업센터, 숙박, 고시원, 재개발; or realEstateTypes (A01, C02, D01...). Default: 아파트, 재건축, 분양권" },
    sort: SORT,
    size: { type: "integer", default: 30, max: 120, description: "How many 매물, up to 120 (the site gives 30 at a time, 2 s each). Next page: cursor" },
    lines: { type: "boolean", description: "true: each 매물 in one short line (number, name, 동, price, size, floor, direction, year, 용도지역, 관리비, what the 중개사 wrote), over a hundred in one answer with size 120: for choosing or comparing among many" },
    brief: { type: "boolean", default: false, description: "true: each 매물 once, about 30 in one answer. Left out: the same 매물 as each other 중개사 posted it (how many and their price range stay) and picture addresses. For lists, comparisons and counts" },
    cursor: { type: "string", description: "The previous answer's cursor, for the next page" },
  },
  redevelopment_areas: {
    near: { type: "string", required: true, description: "A 동, 구 or 시 by name (put the 시 before a name many cities have: \"부산 동구\"), 서울 or a 광역시 whole, or a station or complex for what is around it" },
    step: { type: "array", items: { type: "string", enum: STEPS }, words: STEP_WORDS, default: [], description: "Only the 구역 at these 사업단계: [\"관리처분인가\"]. Left out: all, with the count of each" },
    within_m: { type: "integer", max: 8000, description: "Metres around the place instead of the 동, 구 or 시 itself, up to 8000" },
    size: { type: "integer", default: 100, max: 400, description: "구역 in the answer, 1 to 400; the counts are of all" },
  },
  redevelopment: {
    area: { type: "integer", required: true, description: "redevelopmentAreaNumber (naverland_search kind redevelopmentAreas)" },
    size: { type: "integer", default: 30, max: 30, description: "매물 per page, 1 to 30" },
    brief: { type: "boolean", default: false, description: "true: each 매물 once, about 30 in one answer. Left out: the same 매물 as each other 중개사 posted it (how many and their price range stay) and picture addresses. For lists, comparisons and counts" },
    cursor: { type: "string", description: "The previous answer's listings.cursor, for the next page of 매물" },
  },
  what_residents_say: {
    complex: COMPLEX,
    about: { type: "array", items: { type: "string" }, description: "Only posts with one of these words, of the newest 100: [\"주차\", \"층간소음\", \"관리비\"]" },
    residents_only: { type: "boolean", default: false, description: "true: only posts of people who proved to Naver that they live there or own a home there (fewer, and older)" },
    sort: { type: "string", default: "LATEST", enum: ["LATEST", "POPULAR"], words: { 최신순: "LATEST", newest: "LATEST", 인기순: "POPULAR", 추천순: "POPULAR", best: "POPULAR" }, description: "LATEST or POPULAR" },
    replies_of: { type: "integer", description: "id of one post: gives the answers to it instead" },
    cursor: { type: "string", description: "next_cursor of the answer before, for older posts" },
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
const HEATING: Record<string, string> = { HT001: "개별난방", HT002: "중앙난방", HT003: "개별냉난방", HT004: "중앙냉난방", HT005: "지역난방", HT006: "지역냉난방" };
const FUEL: Record<string, string> = { HF001: "도시가스", HF002: "열병합", HF003: "기름", HF004: "전기", HF005: "심야전기", HF006: "태양열", HF007: "LPG", HF008: "지열" };
const CHECKED: Record<string, string> = { NONE: "무검증", DOC: "홍보확인서", DOCV2: "홍보확인서", NDOC1: "홍보확인서", NDOC2: "홍보확인서", TEL: "전화확인", SITE: "현장확인", S_VR: "현장확인", MOBL: "모바일확인", OWNER: "모바일확인", LESR: "임대인 확인" };
const directionRead = (d: unknown, by: unknown): string | undefined => { const w = Object.entries(DIRECTION_WORDS).find(([, c]) => c === d)?.[0]; return w === undefined ? undefined : `${w}${by ? ` (${String(by)})` : ""}`; };
/** The size of a 매물 in words; a plot of land has its own area only. */
const sizeRead = (s: Record<string, unknown>): string | undefined => {
  const m2 = (v: unknown): boolean => Number(v) > 0, pyeong = (v: unknown): number => Math.round(Number(v) / 3.3058);
  return m2(s.exclusiveSpace) ? `전용 ${String(s.exclusiveSpace)}㎡${m2(s.supplySpace) ? ` (공급 ${String(s.supplySpace)}㎡, ${pyeong(s.supplySpace)}평)` : ""}` : m2(s.landSpace) ? `대지 ${String(s.landSpace)}㎡ (${pyeong(s.landSpace)}평)${m2(s.floorSpace) ? `, 연면적 ${String(s.floorSpace)}㎡ (${pyeong(s.floorSpace)}평)` : ""}` : undefined;
};
/** loan is 0 both for none and for not said; the page has a line for 융자금 only when the 중개사 said it (loanTypeCode). */
function loanRead(p: Record<string, unknown>): string {
  if (Number(p.loan) > 0) return `${wonInWords(p.loan)}`;
  return p.loanTypeCode === "00" ? "없음 (said by the 중개사)" : p.loanTypeCode === "10" ? "시세의 30% 미만" : p.loanTypeCode === "20" ? "시세의 30% 이상" : "not said: loan 0 here does not mean there is none";
}
/**
 * The lease a 매물 for sale has now (기보증금/월세), as its page shows it: only there, never in a list. Of 8 shops and flats read on 2026-12-31 four had it
 * (송도's bank: 2.5억 and 980만원 a month on 23.5억, the 5.6% its 중개사 wrote).
 */
function leaseOf(info: Record<string, unknown>): { deposit: number; rent: number; cash: number; percent?: number } | undefined {
  const p = isRecord(info.priceInfo) ? info.priceInfo : {}, price = Number(p.price) || 0, deposit = Number(p.previousDeposit) || 0, rent = Number(p.previousMonthlyRent) || 0;
  if (/^B/.test(String(p.tradeType ?? "")) || price <= 0 || deposit + rent <= 0) return undefined;
  const cash = price - deposit;
  return { deposit, rent, cash, ...(rent > 0 && cash > 0 ? { percent: Math.round((rent * 12 / cash) * 1000) / 10 } : {}) };
}
function leaseRead(l: ReturnType<typeof leaseOf>): string | undefined {
  if (l === undefined) return undefined;
  return `기보증금 ${l.deposit > 0 ? wonInWords(l.deposit) : "0"}${l.rent > 0 ? `, 월세 ${wonInWords(l.rent)}` : " (전세)"}: ${l.cash > 0 ? `${wonInWords(l.cash)} beside the deposit buys it` : "the deposit is as much as the price"}${l.percent !== undefined ? `, ${l.percent}% a year (월세 x 12 / (매매가 - 보증금)) before 취득세, 재산세, repairs, empty months and interest` : ""}. As the 중개사 wrote it: whether the tenant is still there and until when is in the lease`;
}
/** What the site's page says of a 매물 where its data has codes only: MV001 was not known for 즉시입주. */
/** "프리미엄 8억 2,500만원 ~ 8억 5,500만원": of a 분양권, over its 분양가; the site's list has it only where several 중개사 posted the 매물. */
function premiumRead(d: unknown): string | undefined {
  const sums = isRecord(d) && isRecord(d.representativePriceInfo) ? d.representativePriceInfo.premiumPrice : undefined;
  if (!isRecord(sums) || !(Number(sums.minPrice) > 0)) return undefined;
  return `프리미엄 ${wonInWords(sums.minPrice)}${Number(sums.maxPrice) > Number(sums.minPrice) ? ` ~ ${wonInWords(sums.maxPrice)}` : ""}`;
}
function articleRead(info: Record<string, unknown>): Record<string, string> {
  const d = isRecord(info.detailInfo) ? info.detailInfo : {}, at = (k: string): Record<string, unknown> => (isRecord(d[k]) ? d[k] : {});
  const move = at("movingInInfo"), f = at("facilityInfo"), v = at("verificationInfo"), space = at("spaceInfo");
  const day = move.movingInDate !== undefined && move.movingInDate !== null ? String(move.movingInDate) : undefined;
  const when = move.movingInType === "MV001" ? "즉시입주" : move.movingInType === "MV002" ? `${day ?? "정한 날"} 이내` : move.movingInType === "MV003" ? `${day ?? "정한 날"} 이후` : day;
  const said = { size: sizeRead(at("sizeInfo")), move_in: when === undefined ? undefined : `${when}${move.movingInNegotiation === true ? ", 협의 가능" : ""}`, direction: directionRead(space.direction, space.directionStandard),
    heating: [HEATING[String(f.heatingAndCoolingSystemType)], FUEL[String(f.heatingEnergyType)]].filter(Boolean).join(", ") || undefined, checked: CHECKED[String(v.verificationType)], lease_now: leaseRead(leaseOf(info)), loan: loanRead(isRecord(info.priceInfo) ? info.priceInfo : {}),
    // right is 0 for 무권리 and for a 권리금 nobody wrote down.
    key_money: !isRecord(info.priceInfo) || info.priceInfo.right === undefined ? undefined : Number(info.priceInfo.right) > 0 ? `권리금 ${wonInWords(info.priceInfo.right)}` : "권리금 not given here: right 0 does not mean there is none, the 중개사's articleDescription may say (무권리)",
    premium: isRecord(info.priceInfo) && Number(info.priceInfo.premium) > 0 ? `프리미엄 ${wonInWords(info.priceInfo.premium)}${Number(info.priceInfo.presalePrice) > 0 ? ` over the 분양가 of ${wonInWords(info.priceInfo.presalePrice)}` : ""}${Number(info.priceInfo.optionPrice) > 0 ? `, options ${wonInWords(info.priceInfo.optionPrice)}` : ""}` : undefined };
  return Object.fromEntries(Object.entries(said).filter((e): e is [string, string] => e[1] !== undefined));
}
/** The 건축물대장 of the building in one line. */
function buildingRead(b: Record<string, unknown> | undefined): string | undefined {
  if (b === undefined) return undefined;
  const ratio = isRecord(b.buildingRatioInfo) ? b.buildingRatioInfo : {}, park = isRecord(b.parkingInfo) ? b.parkingInfo : {}, zone = isRecord(b.specialPurposeInfo) ? b.specialPurposeInfo : {};
  const day = /^(\d{4})(\d{2})(\d{2})$/.exec(String(b.useApprovalDate ?? "")), some = (v: unknown, unit: string, before = ""): string | undefined => (Number(v) > 0 ? `${before}${String(v)}${unit}` : undefined);
  const purposes = ["area", "district", "zone"].map((k) => (isRecord(zone[k]) ? (zone[k] as Record<string, unknown>).purpose : undefined)).filter((x) => typeof x === "string" && x !== "");
  return [b.roadNameAddress, b.buildingUse, b.structure, day ? `사용승인 ${day[1]}-${day[2]}-${day[3]}` : undefined, some(b.householdNumber, "세대"), some(b.familyNumber, "가구"), some(b.hoNumber, "호"), some(ratio.floorAreaRatio, "%", "용적률 "), some(ratio.buildingCoverageRatio, "%", "건폐율 "),
    some(park.totalParkingCount, "대", "주차 "), some(b.elevatorCount, "대", "승강기 "), ...purposes].filter((x) => typeof x === "string" && x !== "").join(", ") || undefined;
}
/** One 매물 without what repeats: its copies by other 중개사 (their number and prices stay) and the addresses of pictures (their number stays). */
function once(row: unknown): unknown {
  if (!isRecord(row)) return row;
  const { representativeArticleInfo: a, duplicatedArticleInfo: d, ...rest } = row, out: Record<string, unknown> = { ...rest };
  if (isRecord(a)) {
    const { articleMedia: _same, articleMediaDto: m, ...own } = a;
    // supplySpaceName "84" of a 전용 59.96㎡ home was read as 전용 84㎡.
    const size = sizeRead(isRecord(own.spaceInfo) ? own.spaceInfo : {});
    const price = priceRead(own), premium = premiumRead(d); if (price.price_read !== undefined && premium !== undefined) price.price_read += ` (${premium})`;
    out.representativeArticleInfo = { ...(size !== undefined ? { size_read: size } : {}), ...price, ...own, ...(isRecord(m) ? { imageCount: m.imageCount } : {}) };
  } else if (a !== undefined) out.representativeArticleInfo = a;
  if (isRecord(d)) { const { articleInfoList: _copies, ...sum } = d; out.duplicatedArticleInfo = sum; } else if (d !== undefined) out.duplicatedArticleInfo = d;
  return out;
}
/** 만원 a 평 of the 대지, for what is sold by its land: a model worked it out by hand for 55 buildings of 성수동. */
function perLand(a: Record<string, unknown>): number | undefined {
  const space = isRecord(a.spaceInfo) ? a.spaceInfo : {}, price = isRecord(a.priceInfo) ? Number(a.priceInfo.dealPrice) : 0, land = Number(space.landSpace);
  return a.tradeType === "A1" && price > 0 && land > 0 && !(Number(space.exclusiveSpace) > 0) ? Math.round(price / 10_000 / (land / 3.3058)) : undefined;
}
/** A 매물 with what one chooses by, in a fifth of the letters: a model that asked for 143 plots of land read 36. */
function line(row: unknown): unknown {
  const r = once(row); if (!isRecord(r) || !isRecord(r.representativeArticleInfo)) return r;
  const { representativeArticleInfo: a, duplicatedArticleInfo: d, ...rest } = r, part = (k: string): Record<string, unknown> => (isRecord(a[k]) ? a[k] as Record<string, unknown> : {});
  const price = part("priceInfo"), detail = part("articleDetail"), place = part("address"), made = String(part("buildingInfo").buildingConjunctionDate ?? "").slice(0, 4), sums = isRecord(d) && isRecord(d.representativePriceInfo) ? d.representativePriceInfo : {}, by = a.tradeType === "A1" ? "dealPrice" : "warrantyPrice", span = isRecord(sums[by]) ? sums[by] as Record<string, unknown> : {};
  const fee = Number(price.managementFeeAmount) || 0, dong = a.dongName === undefined || a.dongName === "" ? undefined : `${String(a.dongName).replace(/동$/, "")}동`;
  const out: Record<string, unknown> = {
    no: a.articleNumber, name: a.complexName ?? a.articleName, dong, where: place.sector, price: a.price_read, won: price[by], rent_won: a.tradeType === "B2" || a.tradeType === "B3" ? price.rentPrice : undefined,
    asked: Number(span.minPrice) > 0 && span.minPrice !== span.maxPrice ? `${wonInWords(span.minPrice)}~${wonInWords(span.maxPrice)} by 중개사` : undefined,
    size: a.size_read, per_land_pyeong_man_won: perLand(a), floor: detail.floorInfo === "-" ? undefined : detail.floorInfo, faces: directionRead(detail.direction, undefined), built: /^\d{4}$/.test(made) ? made : undefined, zone: part("landInfo").areaUsage, fee: fee > 0 ? `관리비 ${wonInWords(fee)}` : undefined,
    agents: isRecord(d) && Number(d.realtorCount) > 1 ? d.realtorCount : undefined, says: typeof detail.articleFeatureDescription === "string" ? detail.articleFeatureDescription.trim() || undefined : undefined, checked: part("verificationInfo").articleConfirmDate, ...rest,
  };
  return Object.fromEntries(Object.entries(out).filter(([, v]) => v !== undefined && v !== null));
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
  // Beside 공덕역 10 of 30 아파트 stood out of order by their 전용면적, none by the 공급면적.
  if (sort === "SPACE_DESC") return "largest first goes by the 공급면적 (오피스텔 the 계약면적, 토지 the 대지면적), not by the 전용면적: for the largest 전용면적 compare spaceInfo.exclusiveSpace of the first rows";
  if (!sort.startsWith("PRICE_")) return undefined;
  const [word, key] = sort === "PRICE_ASC" ? ["lowest", "minPrice"] : ["highest", "maxPrice"];
  return `ordered by the ${word} price any 중개사 posted for the same 매물: duplicatedArticleInfo.representativePriceInfo (${key}) where a row has it, which can differ from representativeArticleInfo.priceInfo. 월세 counts as 보증금 + 100 x 월세`;
}
/** The asking prices of one complex by size, for a model that counted 187 lines of 엘시티 by hand (2026-12-30). 월세 is left out: its two sums make no one price. */
function askedBySize(rows: readonly unknown[]): Array<Record<string, unknown>> | undefined {
  const by = new Map<string, number[]>(), names = new Set<unknown>();
  for (const r of rows) {
    if (!isRecord(r)) continue;
    names.add(r.name);
    const size = /^전용 [\d.]+㎡/.exec(String(r.size ?? ""))?.[0], trade = /^(매매|전세)/.exec(String(r.price ?? ""))?.[0], won = Number(r.won);
    if (size !== undefined && trade !== undefined && won > 0) by.set(`${trade}|${size}`, [...(by.get(`${trade}|${size}`) ?? []), won / 10_000]);
  }
  if (names.size !== 1 || rows.length < 5 || by.size === 0) return undefined;
  return [...by].map(([k, l]) => {
    l.sort((x, y) => x - y); const [trade, size] = k.split("|"), mid = l.length >> 1;
    return { trade, size, count: l.length, lowest_man_won: l[0], median_man_won: l.length % 2 === 1 ? l[mid] : Math.round((l[mid - 1]! + l[mid]!) / 2), highest_man_won: l.at(-1) };
  });
}
/** "평당 얼마": the middle of the 매매 asked for a 평, which a model guessed from five of 120 지식산업센터. Land has its own figure. */
function askedByPyeong(rows: readonly unknown[]): string {
  const of = (key: string): number[] => rows.flatMap((r) => {
    const a = isRecord(r) && isRecord(r.representativeArticleInfo) ? r.representativeArticleInfo : {}, space = isRecord(a.spaceInfo) ? a.spaceInfo : {}, won = Number(isRecord(a.priceInfo) ? a.priceInfo.dealPrice : 0), m2 = Number(space[key]);
    return a.tradeType === "A1" && won > 0 && m2 > 0 && perLand(a) === undefined ? [Math.round(won / 10_000 / (m2 / 3.305785))] : [];
  }).sort((x, y) => x - y);
  const said = (l: number[]): string => { const at = (q: number): number => l[Math.min(l.length - 1, Math.floor(l.length * q))]!; return `median ${at(0.5)}, the middle half ${at(0.25)} to ${at(0.75)}`; }, own = of("exclusiveSpace"), supply = of("supplySpace");
  return own.length < 4 ? "" : `; asked for each 평 in 만원, over the ${own.length} 매매 rows here: of 전용면적 ${said(own)}${supply.length === own.length ? `; of 공급면적 ${said(supply)}` : ""}`;
}
/**
 * Of an 아파트 Naver puts the posts of its agents together; of a shop or a 지식산업센터 it often does not: of 120 of 문정동 31 were
 * the same floor, size and price again, one of them five times. The first of such rows, by place in the list.
 */
function repeated(rows: readonly unknown[]): Map<number, number> {
  const first = new Map<string, number>(), again = new Map<number, number>();
  rows.forEach((r, i) => {
    // "고/25" is any upper floor, so two such rows can be two homes; "10/15" is one floor.
    if (!isRecord(r) || !/^B?\d+\//.test(String(r.floor ?? "")) || r.size === undefined || !(Number(r.won) > 0)) return;
    const key = JSON.stringify([r.name, r.dong, r.where, r.floor, r.size, r.won, r.rent_won]), had = first.get(key);
    if (had === undefined) first.set(key, i); else again.set(i, had);
  });
  return again;
}
/**
 * "마이너스피야?" was answered with the asking prices of the one complex that had 매물: no minus. The ministry had 115 sales
 * of 분양권 in the 동 that year, those of the next complex 2억 under the 분양가.
 */
function soldRights(kinds: readonly string[], trade: readonly string[], where: string | undefined): string | undefined {
  // 입주권 are looked for as ["분양권", "재개발"]; with 아파트 among them it is a search for homes.
  if (!kinds.some((k) => /^B0/.test(k)) || kinds.some((k) => /^A0/.test(k)) || !trade.includes("A1")) return undefined;
  return `these are asking prices, and only of complexes with 매물 now. What 분양권 and 입주권 were sold for, and whether above or below their 분양가 (프리미엄, 마이너스피), is told by the sales, of every complex: datagokr_home_deals({"region": "${where ?? "<구 동>"}", "home": "presale_right", "from": "${yearAgo().slice(0, 7)}"}), beside the 분양가 of each: applyhome_results({"name": "<단지>"})`;
}
function listed(given: Envelope, brief: boolean | "lines", sort: string): Envelope {
  const env = noted(given, ordered(sort));
  if (!env.ok || !isRecord(env.data) || !Array.isArray(env.data.rows)) return env;
  const rights = env.data.rows.filter((r) => isRecord(r) && isRecord(r.representativeArticleInfo) && /^B0/.test(String(r.representativeArticleInfo.realEstateType)));
  const silent = rights.filter((r) => premiumRead((r as Record<string, unknown>).duplicatedArticleInfo) === undefined).length;
  const of = silent === 0 ? env : noted(env, `the 프리미엄 of ${silent} of the ${rights.length} 분양권 is not in the site's list: naverland_article gives it (in_words.premium)`);
  if (brief === "lines") {
    const rows = env.data.rows.map(line), lands = rows.flatMap((r) => (isRecord(r) && typeof r.per_land_pyeong_man_won === "number" ? [r.per_land_pyeong_man_won] : [])).sort((x, y) => x - y), at = (q: number): number => lands[Math.min(lands.length - 1, Math.floor(lands.length * q))]!;
    const land = lands.length === 0 ? "" : `; per_land_pyeong_man_won is the asking price in 만원 for each 평 of the 대지, the building's worth in it${lands.length < 4 ? "" : ` (these ${lands.length} rows: median ${at(0.5)}, the middle half ${at(0.25)} to ${at(0.75)}; one building can stand in several rows)`}`;
    const again = repeated(rows), once1 = (l: readonly unknown[]): unknown[] => l.filter((_, i) => !again.has(i));
    for (const [i, at] of again) rows[i] = { ...rows[i] as Record<string, unknown>, same_as: (rows[at] as Record<string, unknown>).no };
    const copies = again.size === 0 ? "" : `; ${again.size} of these ${rows.length} rows are the same floor, size and price as one before (same_as has its no): most likely one 매물 posted by several 중개사 that Naver did not put together, so total is more than there are; they count once in the medians here`;
    const sizes = askedBySize(once1(rows)), pyeong = askedByPyeong(once1(env.data.rows));
    return noted({ ...of, data: { ...env.data, ...(sizes === undefined ? {} : { asked_by_size: sizes }), rows } }, `each 매물 in one line: no is its articleNumber (all of one: naverland_article), won the 매매가 or 보증금, asked the range where 중개사 differ, agents how many posted it, says what the 중개사 wrote${sizes === undefined ? "" : `; asked_by_size counts the ${rows.length - again.size} rows of this answer only${env.data.has_next === true ? `, NOT all 매물 of the complex (has_next)${sort === "PRICE_ASC" ? ", and the cheapest of them, so these medians are too low" : sort === "PRICE_DESC" ? ", and the dearest of them, so these medians are too high" : ""}: ask for one size with pyeong to have all of it` : ""}`}${land}${pyeong}${copies}`);
  }
  if (brief && env.data.rows.length > 30) return { ...noted(of, `these ${env.data.rows.length} rows are more than one answer holds: lines: true gives each in one line, all of them together`), data: { ...env.data, rows: env.data.rows.map(once) } };
  return brief ? { ...of, data: { ...env.data, rows: env.data.rows.map(once) } } : told(of, env.data.rows, false);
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
interface Limits { rooms_min: number; fee_max: number; no_loan: boolean; options: string[]; floor: string[]; direction: string[]; households_min: number; built_within: number; built_over: number; parking_min: number; ev_charger: boolean; entrance: string[]; move_in_now: boolean; price_min: number; price_max: number; deposit_min: number; deposit_max: number; rent_min: number; rent_max: number; area_min: number; area_max: number; walk_max: number }
interface Area { type: "GUN" | "EUP"; numbers: string[]; names: string[] }
interface Place { name: string; x: number; y: number; reach: number; others: string[]; /** The 구, 군, 동, 읍 or 면 itself, where the name is one: the site keeps to it. */ area?: Area }
/** The conditions as the site's own map sends them. Prices are 원: "1000" for 1천만 would silently find nothing. */
function limitsOf(a: Partial<Limits>): Record<string, unknown> | Envelope {
  const won = (["price_min", "price_max", "deposit_min", "deposit_max", "rent_min", "rent_max"] as const).filter((k) => a[k] !== undefined && a[k]! > 0 && a[k]! < 10_000);
  // 전세 up to 3억 as 30000 passed as 3만원, and "0 매물" was told of a 구 with hundreds. Nothing is sold for under 100만원 or let for a 보증금 under 30만원.
  const low = ([["price_min", 1_000_000], ["price_max", 1_000_000], ["deposit_min", 300_000], ["deposit_max", 300_000]] as const).filter(([k, least]) => a[k] !== undefined && a[k]! >= 10_000 && a[k]! < least).map(([k]) => k);
  if (low.length > 0) return bad([`${low.join(", ")} ${low.length > 1 ? "are" : "is"} in 원, and ${a[low[0]!]} 원 is less than any ${low[0]!.startsWith("price") ? "home costs" : "보증금"}: for ${a[low[0]!]}만원 give ${a[low[0]!]! * 10_000}. Nothing was sent.`]);
  if (won.length > 0) return bad([`${won.join(", ")} ${won.length > 1 ? "are" : "is"} in 원, not 만원: 1천만원 is 10000000, 100만원 is 1000000; nothing was sent.`]);
  if (a.fee_max !== undefined && a.fee_max < 1000) return bad([`fee_max is in 원, not 만원: 10만원 is 100000; nothing was sent.`]);
  const turned = (["price", "deposit", "rent", "area"] as const).find((k) => a[`${k}_min`] !== undefined && a[`${k}_max`] !== undefined && a[`${k}_min`]! > a[`${k}_max`]!);
  if (turned !== undefined) return bad([`${turned}_min (${a[`${turned}_min`]}) is more than ${turned}_max (${a[`${turned}_max`]}); nothing was sent.`]);
  const range = (min?: number, max?: number): Record<string, number> | undefined => (min === undefined && max === undefined ? undefined : { ...(min !== undefined ? { min } : {}), ...(max !== undefined ? { max } : {}) });
  const space = range(a.area_min, a.area_max);
  if (a.parking_min !== undefined && a.parking_min !== 1 && a.parking_min !== 1.5) return bad([`parking_min is 1 or 1.5 (주차대수 for each 세대), the two the site knows, not ${a.parking_min}; nothing was sent.`]);
  const parking = [...(a.parking_min === undefined ? [] : [a.parking_min === 1 ? "PKF01" : "PKF02"]), ...(a.ev_charger ? ["PKF03"] : [])];
  return Object.fromEntries(Object.entries({
    dealPrice: range(a.price_min, a.price_max), warrantyPrice: range(a.deposit_min, a.deposit_max), rentPrice: range(a.rent_min, a.rent_max),
    space, filtersExclusiveSpace: space === undefined ? undefined : true, walkingMinuteToSubwayStation: range(undefined, a.walk_max),
    floorTypes: a.floor?.length ? a.floor : undefined, directionTypes: a.direction?.length ? a.direction : undefined, moveInTypes: a.move_in_now ? ["MVF01"] : undefined,
    // The site's own list of conditions and their values, read from its script on 2026-12-29; each changes what comes, and the 매물 keep it.
    roomCount: a.rooms_min === undefined || a.rooms_min < 1 ? undefined : ["RCF01", "RCF02", "RCF03", "RCF04"].slice(Math.min(a.rooms_min, 4) - 1),
    managementFee: range(undefined, a.fee_max), loanRatioType: a.no_loan ? "00" : undefined, optionTypes: a.options?.length ? a.options : undefined,
    parkingTypes: parking.length > 0 ? parking : undefined, entranceTypes: a.entrance?.length ? a.entrance : undefined,   // PKF01 1 a home, PKF02 1.5, PKF03 a charger; two of them: both (393 and 1,441 매물, together 350)
    householdNumber: range(a.households_min), approvalElapsedYear: range(a.built_over === undefined ? undefined : a.built_over + 1, a.built_within === undefined ? undefined : a.built_within + 1),   // the site counts the year of completion as the first: a home of 2021 is 6 in 2026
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
/** 30평대 given as 30 to 39 finds homes of 30 to 39㎡, a third of what was meant, and nothing said so. */
function inPyeong(a: Partial<Limits> & { kinds: string[] }): string | undefined {
  const [min, max] = [a.area_min, a.area_max];
  return min === undefined || max === undefined || min < 20 || max > 49 || max - min > 10 || !a.kinds.some((k) => /^A0[14]$/.test(k)) ? undefined
    : `area_min and area_max are ㎡ of 전용면적: ${min} to ${max}㎡ is about ${Math.round((min * 1.33) / 3.3058)} to ${Math.round((max * 1.33) / 3.3058)}평 as people say it. For ${min}평 to ${max}평 give ${Math.round((min * 3.3058) / 1.33)} to ${Math.round((max * 3.3058) / 1.33)}`;
}
/** Of ten old complexes of 부천 중동 given for 1.5, KB has 0.38 for 설악주공 (a 중개사 wrote 3.4) and 1.19 for 중흥신동아영남 (797): each 매물 carries what was typed for it. */
function parkingSaid(a: Partial<Limits>): string | undefined {
  return a.parking_min === undefined ? undefined : `parking_min goes by the 주차대수 the 중개사 typed for each 매물, which is wrong in some: a complex with only one or two 매물 here may have far less. Which complexes really have it: kbland_area_complexes({"region": "<동>", "parking_min": ${a.parking_min}})`;
}
/** Compared on 2026-12-30: 상가 for rent in 파주 목동동 were 1,448 here, and at KB 475, or 1,387 with each 중개사's posting; 사무실 in 역삼동 7,674 and 2,675. The other kinds came out alike. */
function postedEach(kinds: string[]): string | undefined {
  const named = [["D02", "상가"], ["D01", "사무실"]].filter(([code]) => kinds.includes(code!)).map(([, name]) => name!);
  return named.length === 0 ? undefined : `total counts most ${named.join(" and ")} once for every 중개사 that posted them, up to three times too many, and rows can be the same ${named[0]} again (same floor, size and price): for how many there are, kbland_area_listings({"region": "<동 or 구>", "kinds": [${named.map((n) => `"${n}"`).join(", ")}]}) counts each once`;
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
const REGION_KM = 60, DISTRICT_KM = 12, /** 양평군 to 영등포구, where the site has 양평역: 45 km. */ TOWN_KM = 30;
/** The district a name stands for; 성수동 is 성수동1가 and 성수동2가 together, 영등포동 itself and its 1가 to 8가, which the site has one by one. */
function areaOf(found: Array<{ name: string; number?: string; level?: string }>, word: string): Area | undefined {
  const f = found[0]; if (f?.number === undefined || (f.level !== "GUN" && f.level !== "EUP")) return undefined;
  const stem = f.name.replace(/\d+가$/, ""), all = f.level === "EUP" && !/\d+가$/.test(word) ? found.filter((x) => x.number !== undefined && x.name.replace(/\d+가$/, "") === stem) : [f];
  return { type: f.level, numbers: all.map((x) => x.number!), names: all.map((x) => x.name) };
}
/** Where a name is: the kind its ending says first, then the others. */
/** A place Naver has no name for is looked up on Kakao Map: the refusal sent a model there itself, for the coordinates. */
async function placeOrSpot(ctx: ConnectorContext, near: string): Promise<Place | Envelope> {
  const place = await placeOf(ctx, near); if (!isEnv(place) || !/^no (?:place "|station, )/.test(String(place.error))) return place;
  const spot = await mapSpot(ctx, near.trim().replace(/\s*(?:근처|주변|인근)$/, ""));
  if (spot === undefined) { const has = await mapOffers(ctx, near); return has === "" ? place : { ...place, error: `${String(place.error)}${has}` } as Envelope; }
  return { ...spot, reach: 800, others: [] };
}
/** "마산역 김포" is 김포 마산역; as it was said it found 김포금빛초등학교. */
function cityFirst(said: string): string {
  const m = /^(\S+[역초])\s+(\S+)$/.exec(said);
  return m !== null && !/[역초]$/.test(m[2]!) && regionsNamed(m[2]!).length > 0 ? `${m[2]} ${m[1]}` : said;
}
/**
 * The district a station stands in, beside its name, as many share one: the site puts 양평역 of the 5호선 (영등포구) and of the 경의중앙선 (양평군)
 * on one point in 영등포구, and has 마산역 of 김포 alone. A 시, 군 or 구 elsewhere that begins with the station's name is told.
 */
async function stationAt(ctx: ConnectorContext, name: string, x: number, y: number): Promise<{ name: string; elsewhere?: string }> {
  const at = await call(ctx, "/legalDivision/searchByCoordinate", { query: [["longitude", String(x)], ["latitude", String(y)], ["type", "EUP"]] }), d = at.ok && isRecord(at.data) ? at.data : undefined;
  if (typeof d?.legalDivisionName !== "string") return { name };
  const stem = name.replace(/역$/, ""), away = stem.length < 2 ? undefined : REGIONS.find((r) => r.name.split(" ").at(-1)!.startsWith(stem) && r.province !== d.cityFullName && !d.legalDivisionName!.toString().includes(r.name));
  const city = away?.name.split(" ")[0];   // 창원시, not its 마산합포구: the station is in 마산회원구
  return { name: `${name} (${d.legalDivisionName})`, ...(city !== undefined ? { elsewhere: `the ${name} of ${city}, if that is meant: near: "${city} ${name}"` } : {}) };
}
async function placeOf(ctx: ConnectorContext, saidNear: string): Promise<Place | Envelope> {
  const near = await todaysPlace(ctx, saidNear);
  const point = /^\s*(3[2-9]\.\d+)\s*,\s*(12[4-9]\.\d+|13[0-2]\.\d+)\s*$/.exec(near);
  if (point !== null) return { name: near.trim(), x: Number(point[2]), y: Number(point[1]), reach: 800, others: [] };
  const onMap = await mapStation(ctx, near.trim().replace(/\s*(?:근처|주변|인근)$/, "")); if (onMap !== undefined) return { ...onMap, reach: 800, others: [] };
  const given = near.trim().replace(/\s*(?:근처|주변|인근)$/, "").replace(/초등학교$/, "초"), word = asNamed(cityFirst(given)), kinds = ["subwayStations", "legalDivisions", "elementarySchool", "complexes"];
  // 송도국제도시, 마곡지구 and 목동 신시가지 are said the same way as
  // 동탄2신도시, which is no 법정동: the site found the one complex named 동탄2신도시하우스디더레이크, and 800 m around it were told as the whole.
  const town = /^(.*?\S)\s*(?:(?:국제)?신도시|국제도시|뉴타운|신시가지|(?:택지|택지개발|도시개발)?지구)$/.exec(word);
  if (town !== null && !REGIONS.some((r) => r.name.split(" ").at(-1) === word.split(/\s+/).at(-1))) {   // 수지구 is a 구, not the 지구 of 수
    const env = await call(ctx, "/search/autocomplete/complexes", { query: [["keyword", word], ["page", "0"]] });
    if (!env.ok) return env;
    const plain = word.replace(/\s/g, ""), spots = (isRecord(env.data) && Array.isArray(env.data.list) ? env.data.list.filter(isRecord) : []).flatMap((r) => {
      const c = r.coordinates; return isRecord(c) && typeof c.xCoordinate === "number" && typeof c.yCoordinate === "number" ? [{ x: c.xCoordinate, y: c.yCoordinate, own: String(r.complexName ?? "").replace(/\s/g, "").includes(plain) }] : [];
    });
    if (spots.length >= 3 && spots.some((p) => p.own)) {   // 힐스테이트위례 comes for 위례신도시 too, and stands in it
      const middle = (v: number[]): number => [...v].sort((a, b) => a - b)[Math.floor(v.length / 2)]!, x = middle(spots.map((p) => p.x)), y = middle(spots.map((p) => p.y));
      const far = middle(spots.map((p) => Math.max(Math.abs(p.x - x) * 88_000, Math.abs(p.y - y) * 111_000)));
      return { name: `${word} (the middle of the complexes named so; a new town has no border here)`, x, y, reach: Math.round(Math.min(Math.max(far * 1.5, 2500), 5000) / 100) * 100, others: [] };
    }
    const gu = await call(ctx, "/search/autocomplete/legalDivisions", { query: [["keyword", `${town[1]!}구`], ["page", "0"]] });   // 분당신도시 is 분당구
    const isGu = gu.ok && isRecord(gu.data) && Array.isArray(gu.data.list) && gu.data.list.filter(isRecord).some((r) => new RegExp(`(?:^|\\s)${town[1]!.replace(/[^\p{L}\p{N}]/gu, "")}구$`, "u").test(String(r.legalDivisionName ?? "")));
    const bare = await placeOf(ctx, isGu ? `${town[1]!}구` : town[1]!);
    return isEnv(bare) ? bare : { ...bare, reach: Math.max(bare.reach, 2500) };
  }
  const named = word.replace(/\s*(?:아파트|오피스텔|주상복합)$/, "");
  const first = /역$/.test(word) ? 0 : /[동구읍면리가시군도]$/.test(word) ? 1 : /초$/.test(word) ? 2 : 3;
  // 강릉 and 양평 are the 시 and the 군, 강남 and 판교 the stations; a complex's name (은마) is none of them.
  const bare = first === 3 && word === named;
  const old = formerlySaid(given);
  if (old !== undefined) return { ok: false, cause: "bad_request", error: `${old.error} No 매물 were looked up.`, next_steps: [`Call again with near: ${old.now.map((n) => `"${n}"`).join(", then ")}.`] };
  // The complexes' names leave 아파트 out.
  const asked = ([...(bare ? [["legalDivisions", word], ["subwayStations", `${word}역`]] as Array<[string, string]> : []), [kinds[first]!, first === 3 ? named : word], ...kinds.filter((k, i) => i !== first && !(bare && k === "subwayStations")).map((k): [string, string] => [k, k === "complexes" ? named : word])] as Array<[string, string]>)
    .filter(([k]) => k !== "complexes" || !/[구군]$/.test(word));   // no 구 of that name: a complex with the word in its name (서구스토리움) is another place
  let dong: Place | undefined;   // 평택 고덕 is 고덕동 of 평택시, before a complex with 고덕 in its name (고덕국제신도시파라곤)
  for (const [i, [kind, keyword]] of asked.entries()) {
    if (kind === "complexes" && dong !== undefined) return dong;
    let env = await call(ctx, `/search/autocomplete/${kind}`, { query: [["keyword", keyword], ["page", "0"]] });
    if (!env.ok) return env;
    // 광주 북구 is 전남광주시 북구 here, and is not found under its old name: the last word, with the others somewhere in the name.
    const words = keyword.split(/\s+/);
    if (kind === "legalDivisions" && words.length > 1 && isRecord(env.data) && !(Number(env.data.totalCount) > 0)) {
      const wide = await call(ctx, `/search/autocomplete/${kind}`, { query: [["keyword", words.at(-1)!], ["page", "0"]] });
      if (wide.ok && isRecord(wide.data) && Array.isArray(wide.data.list)) env = { ...wide, data: { ...wide.data, list: wide.data.list.filter(isRecord).filter((r) => words.slice(0, -1).every((w) => String(r.legalDivisionName ?? "").includes(w.replace(/(?:특별시|광역시|특별자치시|시|도)$/, "")))) } };
    }
    // 일산동 gives 일산동구 first and 일산동 itself (일산서구) pages later: the 동 of that name in the same 시 is meant.
    if (kind === "legalDivisions" && isRecord(env.data) && Array.isArray(env.data.list)) {
      const names = (list: unknown): Array<Record<string, unknown>> => (Array.isArray(list) ? list.filter(isRecord) : []), rows = names(env.data.list);
      const gu = String(rows[0]?.legalDivisionName ?? ""), city = gu.split(" ").slice(0, -1).join(" "), pages = Math.min(4, Math.ceil(Number(env.data.totalCount) / Math.max(1, rows.length)));
      if (/동$/.test(word) && gu.endsWith(` ${words.at(-1)!}구`)) {
        const isIt = (r: Record<string, unknown>): boolean => String(r.legalDivisionName ?? "").startsWith(`${city} `) && String(r.legalDivisionName).endsWith(` ${words.at(-1)!}`);
        let own = rows.find(isIt);
        for (let page = 1; own === undefined && page < pages; page++) {
          const more = await call(ctx, `/search/autocomplete/${kind}`, { query: [["keyword", keyword], ["page", String(page)]] });
          if (!more.ok) break;
          own = names(isRecord(more.data) ? more.data.list : undefined).find(isIt);
        }
        if (own !== undefined) env = { ...env, data: { totalCount: 2, list: [own, ...rows.filter((r) => r !== own)] } };
      }
    }
    // 일산 후곡마을: the site finds a complex by its name, not with the town's before it.
    let complex = word;
    if (kind === "complexes" && first === 3 && words.length > 1 && isRecord(env.data) && !(Number(env.data.totalCount) > 0)) {
      const rest = words.slice(1).join(" "), town = words[0]!.replace(/(?:특별시|광역시|특별자치시|시|도)$/, "");
      const alone = await call(ctx, `/search/autocomplete/${kind}`, { query: [["keyword", rest], ["page", "0"]] });
      const there = alone.ok && isRecord(alone.data) && Array.isArray(alone.data.list) ? alone.data.list.filter(isRecord).filter((r) => String(r.legalDivisionName ?? "").includes(town)) : [];
      if (there.length > 0) { env = { ...alone, data: { totalCount: there.length, list: there } }; complex = rest; }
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
      return [{ name: name !== undefined && name !== r.legalDivisionName && typeof r.legalDivisionName === "string" ? `${name} (${r.legalDivisionName})` : name ?? word, x: c.xCoordinate, y: c.yCoordinate, ...(kind === "legalDivisions" ? { number: typeof r.legalDivisionNumber === "string" ? r.legalDivisionNumber : undefined, level: String(r.legalDivisionLevelType ?? "") } : {}) } as { name: string; x: number; y: number; number?: string; level?: string }];
    });
    if (near !== undefined) {
      // "부산" alone is found as 부산역: how wide the region is goes by the word, not by what was found for it.
      const p = near, km = (f: { x: number; y: number }): number => Math.hypot((f.x - p.x) * 111.32 * Math.cos((p.y * Math.PI) / 180), (f.y - p.y) * 111.32);
      found = found.filter((f) => km(f) <= (/[구동읍면리가]$/.test(words.at(-2)!) ? DISTRICT_KM : p.area?.type === "GUN" ? TOWN_KM : REGION_KM)).sort((a, b) => km(a) - km(b)).slice(0, 1);
    }
    if (kind === "complexes" && first === 3) {
      const own = found.filter((f) => isTheComplex(complex, f.name.replace(/ \([^()]*\)$/, "")));
      if (own.length === 0 && found.length > 0) return { ok: false, cause: "bad_request", error: `no station, 동 or school is called "${near === undefined ? word : keyword}" here, only complexes with it in a longer name: ${found.slice(0, 4).map((f) => f.name).join(", ")}. No 매물 were looked up.`, next_steps: [`For ${word} itself: kakao_places({"query": "${word}"}) has its coordinates; then near: "latitude,longitude".`, `For one of those complexes: near with its whole name.`] };
      found = own;
    }
    // 시청역 stands in Seoul, Daejeon and Busan, all under the one name.
    const same = kind === "subwayStations" ? found.filter((f) => f.name === found[0]!.name).length : 0;
    if (same > 1) found = [found[0]!, { ...found[0]!, name: `${same - 1} more stations named ${found[0]!.name} in other cities: put the city before the name for one of them, such as "부산 ${found[0]!.name}"` }, ...found.filter((f) => f.name !== found[0]!.name)];
    if (bare && i === 0 && !new RegExp(`(?:^|\\s)${word.replace(/[^\p{L}\p{N}]/gu, "")}[시군]$`, "u").test(found[0]?.name ?? "")) {
      const named = words.length < 2 ? [] : found.filter((f) => ["동", "읍", "면"].some((e) => f.name.endsWith(` ${words.at(-1)!}${e}`)));
      if (named.length > 0) dong = { ...named[0]!, reach: reachOf(kind, named[0]!.name), area: areaOf(named, word), others: named.slice(1).map((f) => f.name).slice(0, 3) };
      continue;
    }
    // 영등포동 has eight 가 beside itself, and five names come at a time.
    const whole = [...found];
    if (kind === "legalDivisions" && isRecord(env.data) && !/\d+가$/.test(word) && found.some((f) => /\d+가$/.test(f.name) && f.name.replace(/\d+가$/, "") === found[0]!.name.replace(/\d+가$/, ""))) {
      for (let page = 1; page < 4 && whole.length < Number(env.data.totalCount); page++) {
        const more = await call(ctx, `/search/autocomplete/${kind}`, { query: [["keyword", keyword], ["page", String(page)]] }), list = more.ok && isRecord(more.data) && Array.isArray(more.data.list) ? more.data.list.filter(isRecord) : [];
        if (list.length === 0) break;
        whole.push(...list.map((r) => ({ name: String(r.legalDivisionName), x: 0, y: 0, number: String(r.legalDivisionNumber), level: String(r.legalDivisionLevelType) })));
      }
    }
    // 중동 is in Mapo, Bucheon, Haeundae: five of 16 come, 목포시 중동1가 before 해운대구 중동.
    const total = isRecord(env.data) ? Number(env.data.totalCount) : 0, last = words.at(-1)!;
    if (kind === "legalDivisions" && words.length === 1 && total > found.length && found.length > 1 && found[0]!.name.endsWith(` ${last}`) && !/[시군구]$/.test(last)) {
      const own = found.slice(1).filter((f) => f.name.endsWith(` ${last}`));
      found = [found[0]!, ...own.slice(0, 2), { ...found[0]!, name: `more of the ${total} places with ${last} in their name: put the 시 or 구 before it for the one meant` }];
    }
    if (found.length > 0 && kind === "subwayStations") {
      const s = await stationAt(ctx, found[0]!.name, found[0]!.x, found[0]!.y), others = found.slice(1).map((f) => f.name);
      return { ...found[0]!, name: s.name, reach: bare ? 1500 : reachOf(kind, found[0]!.name), others: [...(s.elsewhere !== undefined && near === undefined ? [s.elsewhere] : []), ...others].slice(0, 3) };
    }
    const sight = found.length > 0 && kind === "complexes" ? await mapSight(ctx, given) : undefined;
    if (sight !== undefined) return { ...sight, reach: 800, others: found.map((f) => f.name).slice(0, 3) };
    if (found.length > 0) {
      const area = kind === "legalDivisions" ? areaOf(whole, word) : undefined;
      return { ...found[0]!, reach: bare && kind === "subwayStations" ? 1500 : reachOf(kind, found[0]!.name), ...(area !== undefined ? { area } : {}), others: found.slice(1).map((f) => f.name).filter((n) => !n.startsWith(found[0]!.name) && !(area?.names.includes(n) ?? false) && !(n.startsWith("more of the") && (area?.numbers.length ?? 0) > 1)).slice(0, 3) };
    }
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
  const call = `naverland_area_listings({"near": "${place}", "kinds": ["${found ?? "아파트"}"], "trade": ["매매"], "price_max": 500000000, "sort": "PRICE_ASC", "lines": true})`;
  return noted(env, `${kind === "complexes" ? `these are complexes with these words in the name or address, not all there are. ` : ""}For 매물 of any kind around ${place} (아파트, 오피스텔, 빌라, 단독, 전원주택, 토지, 상가, 사무실...) use one call, not one for each complex: ${call}, with the kinds, the trade (매매, 전세, 월세) and the 원 limits asked for (price_max, deposit_max, rent_max), or without limits`);
}

/** One 구역 can stand here under two numbers (one for each 동), each with 매물 of its own: the cheapest of one is not the cheapest of the 구역. */
function sameName(env: Envelope): string | undefined {
  const list = env.ok && isRecord(env.data) && Array.isArray(env.data.list) ? env.data.list.filter(isRecord) : [], by = new Map<string, unknown[]>();
  for (const r of list) if (typeof r.name === "string") by.set(r.name, [...(by.get(r.name) ?? []), r.redevelopmentAreaNumber]);
  const twice = [...by].filter(([, n]) => n.length > 1);
  return twice.length === 0 ? undefined : `${twice.map(([name, n]) => `${name} is listed under ${n.length} numbers (${n.join(", ")})`).join("; ")}: each has 매물 of its own, so call naverland_redevelopment for every one before saying how many there are or which is the cheapest`;
}

/** The 매물 of the 재개발 구역 at these stages: the site cannot be asked for one, but each 매물 says it. */
function atSteps(env: Envelope, steps: string[], size: number): Envelope {
  if (!env.ok || !isRecord(env.data) || !Array.isArray(env.data.rows)) return env;
  const stepOf = (r: unknown): string => { const a = isRecord(r) && isRecord(r.representativeArticleInfo) ? r.representativeArticleInfo : {}, d = isRecord(a.articleDetail) ? a.articleDetail : {}; return String(d.businessStep ?? "").replace("처분계획", "처분"); };
  const read = env.data.rows as unknown[], fit = read.filter((r) => steps.includes(stepOf(r))), counts = new Map<string, number>(), more = env.data.has_next === true;
  for (const r of read) { const s = stepOf(r) || "no stage given"; counts.set(s, (counts.get(s) ?? 0) + 1); }
  return noted({ ...env, data: { ...env.data, total: fit.length, rows: fit.slice(0, size) } }, [`${fit.length} of the ${read.length} 재개발 매물 ${more ? `read (of ${String(env.data.total)}; cursor goes on)` : "there"} are at ${steps.join(", ")}`,
    `by stage: ${[...counts].sort((x, y) => y[1] - x[1]).map(([s, n]) => `${s} ${n}`).join(", ") || "none"}`, fit.length > size ? `the first ${size} are given (size)` : undefined].filter(Boolean).join("; "));
}

/** The 매물 whose 중개사, any of those who posted it, wrote one of the words: the site has no search in the descriptions. */
/** The rows whose building has such a 연면적; a part of a 공장 let by itself goes by its 전용면적, as 233㎡ of a building of 700 is no 200평. The site has a condition for the land of these kinds only. */
function ofBuilding(env: Envelope, min: number, max: number, size: number, last: boolean): Envelope {
  if (!env.ok || !isRecord(env.data) || !Array.isArray(env.data.rows)) return env;
  const m2 = (r: Record<string, unknown>): number => { const i = isRecord(r.representativeArticleInfo) ? r.representativeArticleInfo : {}, s = isRecord(i.spaceInfo) ? i.spaceInfo : {}; return Number(s.exclusiveSpace) || Number(s.floorSpace) || 0; };
  const read = env.data.rows.filter(isRecord), fit = read.filter((r) => m2(r) > 0 && m2(r) >= min && m2(r) <= max), unsaid = read.filter((r) => m2(r) === 0).length;
  return noted({ ...env, data: { ...env.data, ...(last ? { total: fit.length } : {}), rows: last ? fit.slice(0, size) : fit } }, [`${fit.length} of the ${read.length} 매물 ${env.data.has_next === true ? `read (of ${String(env.data.total)}; cursor goes on with the rest)` : "there"} have a building of ${min > 0 ? `${min}㎡ (${Math.round(min / 3.3058)}평)` : "any size"} to ${Number.isFinite(max) ? `${max}㎡ (${Math.round(max / 3.3058)}평)` : "any"}, by the 연면적, or the 전용면적 where a part is offered by itself`,
    unsaid > 0 ? `${unsaid} say no size of the building and are left out` : undefined, last && fit.length > size ? `the first ${size} are given (size)` : undefined].filter(Boolean).join("; "));
}
function thatSay(env: Envelope, words: string[], size: number): Envelope {
  if (!env.ok || !isRecord(env.data) || !Array.isArray(env.data.rows)) return env;
  const textOf = (a: unknown): string => (isRecord(a) && isRecord(a.articleDetail) ? String(a.articleDetail.articleFeatureDescription ?? "") : "");
  const read = env.data.rows as unknown[], more = env.data.has_next === true;
  const fit = read.filter(isRecord).flatMap((r) => {
    const copies = isRecord(r.duplicatedArticleInfo) && Array.isArray(r.duplicatedArticleInfo.articleInfoList) ? r.duplicatedArticleInfo.articleInfoList : [];
    const said = [...new Set([r.representativeArticleInfo, ...copies].map(textOf).filter((t) => words.some((w) => t.includes(w))))];
    return said.length > 0 ? [{ said: said.slice(0, 3), ...r }] : [];
  });
  return noted({ ...env, data: { ...env.data, total: fit.length, rows: fit.slice(0, size) } }, [`${fit.length} of the ${read.length} 매물 ${more ? `read (of ${String(env.data.total)}; cursor goes on with the rest)` : "there"} have ${words.map((w) => `"${w}"`).join(" or ")} in what a 중개사 wrote; the others may allow it and not say so`,
    fit.length > size ? `the first ${size} are given (size)` : undefined].filter(Boolean).join("; "));
}

const AREAS_MOST = 30, STAGES_MOST = 16;
/** Seoul and the 광역시, each as the box its 구 lie in (서해5도, 강화, 군위 and the like left out): the site's map takes 16 km at a time. For what the map alone has; 매물 of a city go by its 구 (`BY_MAP` says which do not). */
const CITIES: Record<string, { box: Box; says: string }> = {
  서울: { box: { left: 126.76, right: 127.19, top: 37.71, bottom: 37.42 }, says: "서울시" }, 부산: { box: { left: 128.79, right: 129.31, top: 35.4, bottom: 34.99 }, says: "부산시" },
  대구: { box: { left: 128.35, right: 128.77, top: 36.02, bottom: 35.6 }, says: "대구시" }, 인천: { box: { left: 126.44, right: 126.8, top: 37.64, bottom: 37.35 }, says: "인천시" },
  광주: { box: { left: 126.65, right: 127.02, top: 35.26, bottom: 35.05 }, says: "전남광주시" }, 대전: { box: { left: 127.24, right: 127.56, top: 36.5, bottom: 36.18 }, says: "대전시" },
  울산: { box: { left: 128.97, right: 129.47, top: 35.73, bottom: 35.4 }, says: "울산시" }, 세종: { box: { left: 127.12, right: 127.42, top: 36.74, bottom: 36.4 }, says: "세종시" },
};
/** A box cut into ones the map takes, 16 km from side to side at most. */
function tilesOf(b: Box): Box[] {
  const kx = 111.32 * Math.cos((((b.top + b.bottom) / 2) * Math.PI) / 180), nx = Math.ceil(((b.right - b.left) * kx) / 16), ny = Math.ceil(((b.top - b.bottom) * 111.32) / 16), w = (b.right - b.left) / nx, h = (b.top - b.bottom) / ny;
  return Array.from({ length: nx * ny }, (_, i) => { const x = i % nx, y = Math.floor(i / nx); return { left: b.left + x * w, right: b.left + (x + 1) * w, bottom: b.bottom + y * h, top: b.bottom + (y + 1) * h }; });
}

/** Seoul or a 광역시 where the word is one. 광주시 is the one in 경기도 too. */
function cityOf(near: string): { key: string; box: Box; says: string } | undefined {
  const key = /^(서울|부산|대구|인천|광주|대전|울산|세종)(?:특별시|광역시|특별자치시|시)?(?:\s*(?:전체|전역))?$/.exec(near)?.[1];
  return key === undefined || /^광주시/.test(near) ? undefined : { key, ...CITIES[key]! };
}
/**
 * The 매물 of one 시, 군, 구, 읍, 면 or 동 by its number: the site's own list of a district, whole however far it reaches. The map's box takes 16 km:
 * 횡성군 lost 둔내면 and 홍천군 내면 told 45 of its 61. It takes one number at a time, of ten digits.
 */
const BY_DISTRICT = "/article/legalDivisionArticleList";
const single = (numbers: readonly string[]): boolean => numbers.length === 1 && /^\d{10}$/.test(numbers[0]!);
/** 서울 and 부산 have more 구 than the pace of the site allows one by one, and their boxes hold all of them; 인천 by its box told 11 구 and 군 without the 723 houses of 강화군. */
const BY_MAP = new Set(["서울", "부산"]);
const TOO_WIDE = /^(?:전국|수도권|경기|강원|충북|충남|전북|전남|경북|경남|제주)(?:도|특별자치도)?(?:\s*(?:전체|전역))?$|^[가-힣]+[남북]도(?:\s*(?:전체|전역))?$/;
/** What the site orders a row by; 월세 counts as 보증금 + 100 x 월세, and the lowest or highest any 중개사 posted. */
function rank(row: unknown, sort: string): number | string {
  const r = isRecord(row) ? row : {}, i = isRecord(r.representativeArticleInfo) ? r.representativeArticleInfo : {}, d = isRecord(r.duplicatedArticleInfo) ? r.duplicatedArticleInfo : {};
  const s = isRecord(i.spaceInfo) ? i.spaceInfo : {}, v = isRecord(i.verificationInfo) ? i.verificationInfo : {}, p = isRecord(i.priceInfo) ? i.priceInfo : {}, all = isRecord(d.representativePriceInfo) ? d.representativePriceInfo : {};
  if (sort === "DATE_DESC") return String(v.articleConfirmDate ?? "");
  if (sort === "SPACE_DESC") return Number(s.supplySpace) || Number(s.landSpace) || 0;
  const won = (k: string): number => { const m = all[k], n = isRecord(m) ? Number(sort === "PRICE_ASC" ? m.minPrice : m.maxPrice) : 0; return n > 0 ? n : Number(p[k]) || 0; };
  return won("dealPrice") || won("warrantyPrice") + 100 * won("rentPrice");
}
/** The first rows of several parts as one list: in the order asked for, or in turn where the order is the site's own. */
function merged(parts: unknown[][], sort: string): unknown[] {
  const turns = Array.from({ length: Math.max(0, ...parts.map((l) => l.length)) }, (_, i) => parts.flatMap((l) => (i < l.length ? [l[i]] : []))).flat();
  if (sort === "RANKING_DESC") return turns;
  const by = sort === "PRICE_ASC" ? 1 : -1;
  return turns.map((r) => [rank(r, sort), r] as const).sort(([x], [y]) => (x < y ? -by : x > y ? by : 0)).map(([, r]) => r);
}
const CITY_MS = 36_000;
const NO_FILTER = { roomCount: [], bathRoomCount: [], optionTypes: [], oneRoomShapeTypes: [], moveInTypes: [], filtersExclusiveSpace: false, floorTypes: [], directionTypes: [], hasArticlePhoto: false, isAuthorizedByOwner: false, parkingTypes: [], entranceTypes: [], hasArticle: false };
/** The 매물 of a whole city: the first page of each part, as one list: of 서울 and 부산 the parts the map takes, of another city each 구 (`exact` has their names: none is counted twice). Of a few parts also the next pages, a round at a time, until there are enough. */
async function overCity(ctx: ConnectorContext, near: string, tiles: readonly unknown[], numbers: string[], size: number, sort: string, ask: (part: number, paging: Record<string, unknown>) => Promise<Envelope>, exact: readonly string[] | undefined, also: string): Promise<Envelope> {
  const began = ctx.now(), most = Math.min(size, tiles.length <= 6 ? MOST : PAGE), each = Math.min(most, PAGE), parts: unknown[][] = [], next: Array<Record<string, unknown> | undefined> = []; let last: Envelope | undefined, why: string | undefined, counted = 0, whole = true;
  for (const i of tiles.keys()) {
    if (last !== undefined && ctx.now() - began > CITY_MS) { why = "the time was up"; break; }
    const env = await ask(i, { size: each, articleSortType: sort });
    if (!env.ok) { if (last === undefined) return env; why = String(env.error ?? "no answer"); break; }
    last = env; const got = isRecord(env.data) ? env.data : {}; counted += Number(got.totalCount) || 0;
    const list = Array.isArray(got.list) ? got.list as unknown[] : []; parts.push(list); const on = got.hasNextPage === true && list.length > 0 && got.lastInfo !== undefined; next.push(on ? { seed: got.seed, lastInfo: got.lastInfo } : undefined); if (got.hasNextPage === true) whole = false;
  }
  let short = false;
  for (let had = each; why === undefined && !short && had < most && next.some((x) => x !== undefined); had += each) for (const i of tiles.keys()) {
    if (next[i] === undefined) continue; if (ctx.now() - began > CITY_MS) { short = true; break; }
    const env = await ask(i, { size: each, articleSortType: sort, ...next[i] }), got = env.ok && isRecord(env.data) ? env.data : undefined, list = Array.isArray(got?.list) ? got.list as unknown[] : [];
    if (got === undefined) { short = true; break; }
    parts[i]!.push(...list); next[i] = got.hasNextPage === true && list.length > 0 ? { seed: got.seed, lastInfo: got.lastInfo } : undefined;
  }
  if (why === undefined && !short && next.every((x) => x === undefined)) whole = true;
  const seen = new Set<string>(), all = merged(parts, sort).filter((r) => { const n = isRecord(r) && isRecord(r.representativeArticleInfo) ? String(r.representativeArticleInfo.articleNumber) : ""; if (n !== "" && seen.has(n)) return false; seen.add(n); return true; }), rows = all.slice(0, most);
  // The site counts a little past the edge of a part, so two parts can count the same 매물: 23 were counted where there are 15.
  if (exact !== undefined && why === undefined) whole = true;
  const total = whole && exact === undefined ? all.length : counted;
  // "대구 whole, 30 of at most 8633" was told of 6 of its 9 구, and quoted as the number of 대구.
  const unread = why === undefined ? [] : exact?.slice(parts.length) ?? [], read = why === undefined ? undefined : `ONLY ${parts.length} of the ${tiles.length} ${exact !== undefined ? "구 and 군" : "parts"} of ${near} were read (${why}), so total is not that of ${near}${unread.length > 0 ? `: ask for the others one by one, near: ${unread.map((g) => `"${g}"`).join(", ")}` : ": ask for one 구 at a time"}; ${rows.length} of ${total} in those read${sort === "RANKING_DESC" ? ", some from each" : ""}`;
  return noted({ ...last!, data: { total, ...(why === undefined ? {} : { total_is_of: exact !== undefined ? exact.slice(0, parts.length) : `${parts.length} of ${tiles.length} parts of the city`, ...(unread.length > 0 ? { not_read: unread } : {}) }), has_next: total > rows.length, cursor: null, rows } }, [
    read ?? `${near} whole${numbers.length > 1 ? ` (${numbers.length} 구 and 군)` : ""}, ${rows.length} of ${whole ? "" : "at most "}${total}${whole ? "" : " (what lies near the edge of two parts of the map is counted in both)"}${sort === "RANKING_DESC" ? ", some from each part of the city" : ""}`,
    total > rows.length ? `there is no next page of a whole city${size > most ? ` and ${most} are the most` : ""}: narrow the conditions, or ask for one ${numbers.length > 1 ? "구" : "읍, 면 or 동"}, which has a cursor` : undefined,
    short ? "the time was up before every part gave as many as asked: the last of these rows can have others missing between them" : undefined,
    also || undefined].filter(Boolean).join("; "));
}

/** The 재개발 구역 of a search with their 사업단계 and 세대수: the site gives five names at a time and the stage of one 구역 per request. */
async function withStages(ctx: ConnectorContext, first: Envelope, from: number, keyword: string): Promise<Envelope> {
  if (!first.ok || !isRecord(first.data) || !Array.isArray(first.data.list) || first.data.list.length === 0) return first;
  const rows = [...first.data.list] as Array<Record<string, unknown>>; let more = first.data.hasNextPage === true, at = from, why: string | undefined;
  while (more && rows.length < AREAS_MOST) {
    const next = await call(ctx, "/search/autocomplete/redevelopmentAreas", { query: [["keyword", keyword], ["page", String(at + 1)]] });
    if (!next.ok || !isRecord(next.data) || !Array.isArray(next.data.list)) { why = `page ${at + 1} failed: ${String(next.error ?? "no answer")}`; break; }
    rows.push(...next.data.list as Array<Record<string, unknown>>); more = next.data.hasNextPage === true; at++;
  }
  let known = 0;
  for (const r of rows.slice(0, STAGES_MOST)) {
    const one = await call(ctx, "/complex/redevelopmentArea/summary", { query: [["redevelopmentAreaNumber", String(r.redevelopmentAreaNumber)]] });
    const info = one.ok && isRecord(one.data) ? one.data.redevelopmentAreaInfoDto : undefined;
    if (!isRecord(info)) { why = `the stage of ${String(r.name)} failed: ${String(one.error ?? "no answer")}`; break; }
    r.businessStep = info.businessStep ?? null; r.totalHouseholdNumber = Number(info.totalHouseholdNumber) || null; known++;
  }
  return noted({ ...first, data: { ...first.data, hasNextPage: more, list: rows } }, [`businessStep is the 사업단계 of each 구역 (null: the site names none); 매물 of every 구역 at a stage: naverland_area_listings({"near": "<구>", "within_m": 8000, "step": ["관리처분인가"]}), one call`,
    known < rows.length ? `not read for the last ${rows.length - known} of the ${rows.length}${why ? ` (${why})` : ""}: naverland_redevelopment gives it by number` : undefined, more ? `more 구역 follow: page: ${at + 1}` : undefined].filter(Boolean).join("; "));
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
export function articleFromPage(html: string): Record<string, unknown> | undefined { return resultOf(html, "priceInfo"); }
/** The one answer in the page's own state whose first key is this. */
function resultOf(html: string, first: string): Record<string, unknown> | undefined {
  const rsc = [...html.matchAll(/self\.__next_f\.push\(\[1,"((?:[^"\\]|\\.)*)"\]\)/g)].map((m) => { try { return JSON.parse(`"${m[1]}"`) as string; } catch { return ""; } }).join("");
  const at = rsc.indexOf(`"result":{"${first}"`);
  if (at < 0) return undefined;
  const start = rsc.lastIndexOf("{\"isSuccess\"", at);
  const text = start >= 0 ? objectAt(rsc, start) : undefined;
  if (text === undefined) return undefined;
  try { const o = JSON.parse(text) as Record<string, unknown>; return isRecord(o.result) ? o.result : undefined; } catch { return undefined; }
}

/** Pages of 매물 read for one answer of with_lease. */
const LEASES = 20;
/**
 * The leases read in the last half hour, by the number and price of the 매물: a second question about the same 동 opened the same pages again,
 * two seconds each, and took three minutes (고덕동, 2026-12-31).
 */
export const LEASES_SEEN = new Map<string, { at: number; lease: ReturnType<typeof leaseOf> }>();
const LEASE_KEPT_MS = 30 * 60_000, LEASES_KEPT = 2000;
async function withLease(env: Envelope, ctx: ConnectorContext): Promise<Envelope> {
  const rows = env.ok && isRecord(env.data) && Array.isArray(env.data.rows) ? env.data.rows.filter(isRecord) : []; if (rows.length === 0) return env;
  // A 보증금 of 1.24억 in a price of 1.29억 made "48%" of 마곡동's best: hardly any money, and a deposit that a small fall of the price leaves uncovered.
  const thin = (l: { deposit: number; cash: number }): boolean => l.cash < (l.deposit + l.cash) * 0.2;
  const read: Array<{ row: Record<string, unknown>; percent: number; had: boolean }> = []; let failed = 0, why: string | undefined;
  for (let i = 0; i < rows.length; i += 3) await Promise.all(rows.slice(i, i + 3).map(async (r, k) => {
    const key = `${String(r.no)} ${String(r.price)}`, seen = LEASES_SEEN.get(key), kept = seen !== undefined && ctx.now() - seen.at < LEASE_KEPT_MS;
    // After a refusal no other page is asked for.
    const page = why === undefined && !kept ? await ctx.siteFetch({ method: "GET", path: `/articles/${String(r.no)}` }) : undefined, info = page?.ok === true && typeof page.data === "string" ? articleFromPage(page.data) : undefined;
    if (page !== undefined && !page.ok) why ??= String(page.error);
    if (info === undefined && !kept) failed++;
    const l = kept ? seen.lease : info === undefined ? undefined : leaseOf(info);
    if (info !== undefined) { LEASES_SEEN.delete(key); LEASES_SEEN.set(key, { at: ctx.now(), lease: l }); if (LEASES_SEEN.size > LEASES_KEPT) LEASES_SEEN.delete(LEASES_SEEN.keys().next().value!); }
    read[i + k] = { percent: l?.percent === undefined ? -1 : thin(l) ? l.percent / 1e6 : l.percent, had: l !== undefined, row: { ...r, ...(l === undefined ? {} : { deposit_now_won: l.deposit, rent_now_won: l.rent, cash_needed_won: l.cash, ...(l.percent !== undefined ? { yield_percent: l.percent } : {}), ...(thin(l) ? { deposit_near_price: true } : {}) }) } };
  }));
  const had = read.filter((r) => r.had).length, order = [...read].sort((x, y) => y.percent - x.percent || Number(y.had) - Number(x.had) || (x.had ? Number(x.row.cash_needed_won) - Number(y.row.cash_needed_won) : 0));
  return noted({ ...env, data: { ...env.data as Record<string, unknown>, rows: order.map((r) => r.row) } }, [
    order.some((r) => r.row.deposit_near_price === true) ? "deposit_near_price: the 보증금 is over 80% of the price. Its yield_percent is high only because so little money is left to pay, and a small fall of the price leaves the deposit uncovered: these come after the others, and are no good yields" : undefined,
    `${had} of these ${rows.length} say what lease they have now (deposit_now_won, rent_now_won): these first, by yield_percent = 월세 x 12 / (매매가 - 보증금), before 취득세, 재산세, repairs, empty months and interest. rent_now_won 0 with a deposit is a 전세, cash_needed_won what buying takes beside it. In a 토지거래허가구역 a home cannot be bought with its tenant left in`,
    "the figures are the 중개사's: a tenant may have left, so the lease and its end are to be seen before buying. Without them: not said, which is not 'no tenant' (the words of the 중개사 can tell: 세안고, 수익률)",
    had * 3 < rows.length && !String(env.note ?? "").includes(" in what a 중개사 wrote") ? 'few of these say it: with says: ["임대중", "임차중", "세안고", "월세", "수익률"] only 매물 whose 중개사 writes of a tenant are read, and most of those do' : undefined,
    failed > 0 ? `the pages of ${failed} could not be read${why !== undefined ? ` (${why})` : " (taken down since)"}: not known for them` : undefined,
    isRecord(env.data) && env.data.has_next === true ? "there are more 매물 than these: cursor goes on, or narrow it by price, floor or says" : undefined].filter(Boolean).join("; "));
}
const handlers: Record<string, (a: Record<string, unknown>, ctx: ConnectorContext, read?: number) => Promise<Envelope>> = {
  async search(raw, ctx) {
    const a = args<{ keyword: string; kind: string; page: number }>("search", raw); if (isEnv(a)) return a;
    // With its town before it ("전주 에코시티더샵2차") the site put 4차 first, and the first is what gets used: the one of that very name leads.
    const find = async (keyword: string): Promise<Envelope> => {
      const env = await call(ctx, `/search/autocomplete/${a.kind}`, { query: [["keyword", keyword], ["page", String(a.page)]] });
      if (a.kind !== "complexes" || !env.ok || !isRecord(env.data) || !Array.isArray(env.data.list)) return env;
      return { ...env, data: { ...env.data, list: veryNameFirst(env.data.list as unknown[], keyword, (r) => (isRecord(r) ? String(r.complexName ?? "") : "")) } };
    };
    const none = (env: Envelope): boolean => env.ok && a.page === 0 && (env.data as { totalCount?: unknown } | null)?.totalCount === 0;
    const add = (e: Envelope, note: string): Envelope => ({ ...e, note: [e.note, note].filter(Boolean).join("; ") });
    const env = a.kind === "redevelopmentAreas" ? await withStages(ctx, await find(a.keyword), a.page, a.keyword) : a.kind === "complexes" ? rightsSaid(ctx, await find(a.keyword)) : await find(a.keyword);
    if (a.kind === "redevelopmentAreas") { const same = sameName(env); if (none(env)) return add(env, `Naver lists no 재개발·재건축 구역 under "${a.keyword}". For the 재건축 of an 아파트: kbland_search({"query": "${a.keyword}"}), then kbland_redevelopment with its COMPLEX_NO (사업시행단계, dates); empty there too: neither site has a project for it`); return same === undefined ? env : add(env, same); }
    if (a.kind === "legalDivisions" || a.kind === "subwayStations") return aroundInstead(env, a.keyword, a.kind);
    if (a.kind !== "complexes") return env;
    // 후곡마을 4단지 of 일산 is 후곡4단지금호한양 here: under its own name only one of 파주 came, and 강선마을 8단지 brought all 18 of 강선마을.
    const village = a.page === 0 ? /^(?:(.*\S)\s+)?(\S+?)마을\s*(\d+)\s*단지$/.exec(a.keyword.trim()) : null;
    if (village !== null) {
      const [, place = "", name, number] = village, listOf = (e: Envelope): Array<Record<string, unknown>> => (e.ok && isRecord(e.data) && Array.isArray(e.data.list) ? e.data.list.filter(isRecord) : []);
      const named = (r: Record<string, unknown>): boolean => String(r.complexName ?? "").includes(name!) && new RegExp(`(?:^|\\D)${number!}단지`).test(String(r.complexName));
      const bare = await find(`${name!} ${number!}단지`), all = [...new Map([...listOf(bare), ...listOf(env)].filter((r) => named(r) && place.split(/\s+/).every((w) => String(r.legalDivisionName ?? "").includes(w.replace(/(?:시|구|동)$/, "")))).map((r) => [String(r.complexNumber), r])).values()];
      if (all.length > 0) return add({ ...bare, data: { hasNextPage: false, totalCount: all.length, list: all } }, `Naver writes some complexes of a 마을 without that word, so "${name!} ${number!}단지" was searched too${new Set(all.map((r) => String(r.legalDivisionName))).size > 1 ? "; these are in different places: look at legalDivisionName for the one meant" : ""}`);
    }
    const instead = aroundInstead(env, a.keyword, a.kind); if (!none(env) || instead !== env) return villasSaid(instead);
    // Its names leave the word out: 은마아파트 finds nothing, 은마 does. Nor do they know a place people say that is no 동 (분당 시범현대).
    const again = await byFewerWords(a.keyword, async (k) => {
      const e = await find(k), d = isRecord(e.data) ? e.data : {}, list = Array.isArray(d.list) ? d.list.filter(isRecord) : [];
      return { env: e, total: Number(d.totalCount ?? 0), places: list.map((r) => `${String(r.complexName ?? "")} ${String(r.legalDivisionName ?? "")}`) };
    });
    if (again !== undefined && isRecord(again.env.data) && Array.isArray(again.env.data.list)) again.env.data.list = numberFirst(again.env.data.list as unknown[], again, (r) => (isRecord(r) ? String(r.complexName ?? "") : ""));
    if (again !== undefined && !again.env.ok) return add(env, `"${again.searched}" was not looked for: ${String(again.env.error ?? "no answer")}`);
    const right = again === undefined || again.total === 0 ? await mapSpelling(ctx, a.keyword) : undefined, meant = right === undefined ? undefined : await find(right);
    if (meant !== undefined && meant.ok && !none(meant)) return villasSaid(add(rightsSaid(ctx, meant), `nothing is called "${a.keyword}"; searched "${right!}", as Kakao Map spells the complex nearest to it: say which one you took`));
    return again === undefined || again.total === 0 ? add(env, "no complex has this name here: try a part of the name, or its 동 before it (대치동 은마); kbland_search knows other spellings. A complex renamed since stands under its name of today: kakao_places({query: \"<the old name>\"}) knows the old one and gives today's")
      : villasSaid(add(again.env, fewerSaid(a.keyword, again)));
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
    const count = isRecord(env.data) && isRecord(env.data.count) ? Object.values(env.data.count) : [];
    const price = isRecord(env.data) && isRecord(env.data.price) ? env.data.price : {}, turned = Number(price.rentMonthlyMinPrice) > Number(price.rentMonthlyMaxPrice) && Number(price.rentMonthlyMaxPrice) > 0;
    return env.ok ? orNoComplex(ctx, a.complex, noted({ ...env, data: inWords(env.data) }, turned ? "rentMonthlyMinPrice and MaxPrice are no range of 월세: each is the 월세 of the 매물 with the lowest and the highest 보증금 (rentMonthlyLease...Price), so read them as two pairs" : undefined), count.every((n) => !(Number(n) > 0))) : env;
  },
  async listings(raw, ctx) {
    const a = args<Partial<Limits> & { complex: number; trade: string[]; pyeong: number[]; dong: Array<string | number>; sort: string; size: number; brief: boolean; lines?: boolean; cursor?: string }>("listings", raw); if (isEnv(a)) return a;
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
    const ask = (pyeongTypes: number[]): Promise<Envelope> => gather(a.size, cur, (size, at) => call(ctx, "/complex/article/list", { body: { size, complexNumber: a.complex, tradeTypes: a.trade, pyeongTypes, dongNumbers: dongs, ...(a.floor?.length ? { floorTypes: a.floor } : {}), ...(a.direction?.length ? { directionTypes: a.direction } : {}), userChannelType: "PC", articleSortType: a.sort, ...at } }));
    const sizes = await Promise.all(a.pyeong.map((n) => surelySize(ctx, a.complex, n)));
    if (sizes.length > 0 && sizes.every((t) => t !== undefined)) {   // sizes, all of them: their types at once
      const once = await ask([...new Set(sizes.flatMap((t) => t!.map((x) => Number(x.id))))]);
      return listed(within(noted(once, `${sizes.map((t, i) => sizeNote(a.pyeong[i]!, "pyeong", t!, t!)).join("; ")}. For the next page give those numbers with the cursor`), a), a.lines === true ? "lines" : a.brief, a.sort);
    }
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
        return listed(within(noted(again, `${notes.join("; ")}. For the next page give those numbers with the cursor`), a), a.lines === true ? "lines" : a.brief, a.sort);
      }
    }
    let out = await orNoComplex(ctx, a.complex, env, Number(env.data.total) === 0 && a.cursor === undefined);
    if (Number(env.data.total) > 0) for (const n of a.pyeong) out = noted(out, await mixedUp(ctx, a.complex, n));
    return listed(within(out, a), a.lines === true ? "lines" : a.brief, a.sort);
  },
  async article(raw, ctx) {
    const given = args<{ article: string | number; costs: boolean }>("article", raw); if (isEnv(given)) return given;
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
    // The tax of a 전세 or 월세 is an empty answer: it is the buyer's.
    const lease = isRecord(info.priceInfo) && /^B/.test(String(info.priceInfo.tradeType ?? ""));
    for (const [k, p] of [["maintenance_fee", "/article/maintenanceFee"], ["agent_fee", "/article/agentFee"], ["tax", "/article/tax"]] as const) {
      if (!given.costs || (lease && k === "tax")) continue;
      const e = await call(ctx, p, { query: q }); extra[k] = e.ok ? e.data : { error: e.error };
    }
    // Which complex, building and plot it is: the page has it beside the 매물, and a 실거래, a 공시가격 or the 건축물대장 is found by it.
    const id = resultOf(html, "key"), key = isRecord(id?.key) ? id.key : {}, address = isRecord(id?.address) ? id.address : {}, kind = isRecord(id?.type) ? id.type.realEstateType : undefined;
    const where = { ...(key.complexNumber !== undefined ? { complex: key.complexNumber, pyeong: key.pyeongTypeNumber, trades: /^A0[567]$/.test(String(kind)) ? `naverland_villa({"complex": ${String(key.complexNumber)}})` : `naverland_trades({"complex": ${String(key.complexNumber)}, "pyeong": ${String(key.pyeongTypeNumber)}})` } : {}), ...(key.pnu !== undefined ? { pnu: key.pnu } : {}), ...address };
    let building: Record<string, unknown> | undefined;
    if (typeof key.pnu === "string" && typeof kind === "string" && !/^E/.test(kind)) {   // a plot of land (E..) has none
      const e = await call(ctx, "/complex/buildingRegistration", { query: [["pnu", key.pnu], ["realEstateType", kind]] });
      if (!e.ok) extra.building = { error: e.error }; else if (isRecord(e.data) && Object.keys(e.data).length > 0) { building = e.data; extra.building = e.data; }
    }
    const illegal = JSON.stringify(info).match(/"isIllegalBuilding":(true|false)/)?.[1], ledger = buildingRead(building);
    const words = { ...articleRead(info), ...(ledger !== undefined ? { building: ledger } : {}), ...(illegal === "true" ? { illegal_building: "위반건축물: a loan, 전세보증보험 or a permit can be refused, and a fine (이행강제금) can come each year; see the 건축물대장" } : illegal === "false" && key.pnu !== undefined ? { illegal_building: "Naver does not mark it as a 위반건축물; what the 건축물대장 of 정부24 says decides, and an extension nobody reported is in neither" } : {}) };
    return noted({ ...page, data: { in_words: words, ...(Object.keys(where).length > 0 ? { where } : {}), ...info, ...extra } }, [key.pnu !== undefined && address.jibun === undefined ? "the 중개사 did not write the 지번 on the page; pnu is the plot the site itself keeps for it, so ask before relying on it" : undefined,
      extra.tax !== undefined && !(isRecord(extra.tax) && extra.tax.error !== undefined) && /^[ABC]0/.test(String(kind ?? "A0")) ? "tax is that of one who buys a home as the only one of the household: acquisitionTax at 1 to 3%. A second home in a 조정대상지역 (all of 서울) or a third elsewhere is 8%, one more or a company 12% (지방세법 제13조의2), and propertyTax and totalRealEstateTax rise too: say whose it is, or ask. agent_fee is the upper limit, without 부가세" : undefined].filter((x) => x !== undefined).join(". ") || undefined);
  },
  async trades(raw, ctx) {
    const a = args<{ complex: number; pyeong: number; trade: string; from?: string; to?: string; type?: string }>("trades", raw); if (isEnv(a)) return a;
    a.from = dayOfMonth(a.from, false); a.to = dayOfMonth(a.to, true);
    if (periods(a.from ?? yearAgo(), a.to ?? today()) === undefined) return bad([`from and to are days as YYYY-MM-DD, from before to (got ${a.from ?? yearAgo()}, ${a.to ?? today()}); nothing was sent.`]);
    const type = a.type ?? await complexType(ctx, a.complex); if (isEnv(type)) return type;
    const ask = (pyeong: number): Promise<Envelope> => call(ctx, "/complex/pyeong/realPrice/list", { query: [["complexNumber", String(a.complex)], ["pyeongTypeNumber", String(pyeong)], ["startDate", a.from ?? yearAgo()], ["endDate", a.to ?? today()], ["tradeType", a.trade], ["realEstateType", type]] });
    const early = await surelySize(ctx, a.complex, a.pyeong); let env = early === undefined ? await ask(a.pyeong) : undefined;
    if (env !== undefined && !nothing(env)) return env.ok ? noted(env, await mixedUp(ctx, a.complex, a.pyeong)) : env;
    const types = early ?? await sizeOf(ctx, a.complex, a.pyeong);
    if (types === undefined) return noted(env!, await mixedUp(ctx, a.complex, a.pyeong));
    if (isEnv(types)) return types;
    const areas = exactAreas(types), lists: Array<{ area: number; rows: Array<Record<string, unknown>> }> = [];
    for (const t of areas.asked) {
      const one = await ask(Number(t.ask.id));
      if (!one.ok) return one; env ??= one;
      if (Array.isArray(one.data)) lists.push({ area: Number(t.area), rows: one.data.filter(isRecord).map((r) => ({ ...r, exclusiveArea: t.area })) });
    }
    const once = eachTradeOnce(lists, (r) => [r.tradeDate, r.floor, r.dealPrice, r.deposit, r.monthlyRent, r.isDelete].join()), rows = once.lists.flatMap((l) => l.rows);
    rows.sort((x, y) => String(y.tradeDate).localeCompare(String(x.tradeDate)));
    return { ...env!, data: rows, note: [areasNote(a.pyeong, "pyeong", areas), twiceNote(once.twice)].filter(Boolean).join("; ") };
  },
  async prices(raw, ctx) {
    const a = args<{ complex: number; pyeong: number; from?: string; to?: string; type?: string; by_date: boolean; each?: "month" | "year" }>("prices", raw); if (isEnv(a)) return a;
    const from = dayOfMonth(a.from, false) ?? yearAgo(), to = dayOfMonth(a.to, true) ?? today(), spans = periods(from, to);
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
  async loan_limit(raw, ctx) {
    const a = args<{ near: string; price?: number; kind: string }>("loan_limit", raw); if (isEnv(a)) return a;
    if (a.price !== undefined && a.price < 10_000_000) return bad([`price is in 원, not 만원: 5억 is 500000000 (got ${a.price}); nothing was sent.`]);
    if (TOO_WIDE.test(a.near.trim())) return bad([`${a.near.trim()} has places in a 규제지역 and places outside it (수원시: 영통구 is a 투기과열지구, 권선구 is not): ask for one 시, 군 or 구 at a time. Nothing was sent.`]);
    const place = await placeOrSpot(ctx, a.near); if (isEnv(place)) return place;
    let number = place.area?.numbers[0], where = place.area?.names[0] ?? place.name;
    if (number === undefined) {
      const at = await call(ctx, "/legalDivision/searchByCoordinate", { query: [["longitude", String(place.x)], ["latitude", String(place.y)], ["type", "EUP"]] }); if (!at.ok) return at;
      if (!isRecord(at.data) || typeof at.data.legalDivisionNumber !== "string") return bad([`the site names no 동 at ${place.name}: give the 구 or 동 as near.`]);
      number = at.data.legalDivisionNumber; where = place.name.includes(String(at.data.legalDivisionName)) ? place.name : `${place.name} (${String(at.data.legalDivisionName)})`;
    }
    const buyers: Record<string, unknown> = {}; let last: Envelope | undefined, zone = "", type = "";
    // Read from the site's own script on 2026-12-30, and seen on its pages: 송도 with a KB시세 of 11.45억 at 70% says 최대 6억원, 부산 with 11.1억 7.77억.
    const cap = a.price === undefined ? undefined : a.price <= 1_500_000_000 ? 600_000_000 : a.price <= 2_500_000_000 ? 400_000_000 : 200_000_000;
    for (const [who, consumerCategory] of [["무주택", "ZERO_WITHOUT_FIRST_PURCHASE"], ["무주택_생애최초", "ZERO_WITH_FIRST_PURCHASE"], ["1주택", "ONE"]] as const) {
      const env = await call(ctx, "/loan/mortgage/ltvInfo", { query: [["loanPurpose", "BUY"], ["consumerCategory", consumerCategory], ["legalDivisionNumber", number], ["realEstateType", a.kind]] }); if (!env.ok) return env;
      const d = isRecord(env.data) ? env.data : {}, ltv = Number(d.ltv); last = env; zone = String(d.regulateTypeName ?? ""); type = String(d.regulateType ?? "");
      buyers[who] = { ltv_pct: Math.round(ltv * 100), ...(a.price !== undefined ? { most_won: Math.round(type === "NONE" ? a.price * ltv : Math.min(a.price * ltv, cap!)) } : {}) };
    }
    const town = /[시군]$/.test(a.near.trim()) && !where.endsWith(a.near.trim().split(/\s+/).at(-1)!);
    return noted({ ...last!, data: { where, zone: { 투기과열: "투기과열지구", 수도권: "수도권, not a 규제지역", 기타지역: "neither 수도권 nor 규제지역" }[zone] ?? zone, buyers } }, [
      "ltv_pct is the share of the KB시세 (감정가 where there is none) a bank may lend for buying, as Naver shows it on a 매물 today", a.price === undefined ? "with price (원) the most in 원 is worked out" : `most_won is worked out from price ${type === "NONE" ? "alone" : `with the ceiling of 수도권 and 규제지역: 6억 up to a home of 15억, 4억 up to 25억, 2억 above`}`,
      "1주택 is for one who keeps the home they have", "DSR (income), other debts and 방공제 can make it less, and 정책대출 (디딤돌, 보금자리론) have limits of their own: a bank says the final sum",
      zone === "투기과열" ? "in a 투기과열지구 ask the 구청 whether it is a 토지거래허가구역 too: there a home cannot be bought with its tenant left in (갭투자)" : undefined,
      town ? `${a.near} has several 구, and they can differ (수원시: 영통구 is a 투기과열지구, 권선구 is not): this is ${where} only` : undefined].filter(Boolean).join("; "));
  },
  async price_now(raw, ctx) {
    const a = args<{ complex: number; pyeong: number; type?: string }>("price_now", raw); if (isEnv(a)) return a;
    const type = a.type ?? await complexType(ctx, a.complex); if (isEnv(type)) return type;
    const env = await forSize(ctx, a, (pyeong) => call(ctx, "/complex/marketPrice/recent", { query: [["complexNumber", String(a.complex)], ["pyeongTypeNumber", String(pyeong)], ["realEstateType", type], ...CP.map((c): [string, string] => ["cpList[]", c])] }));
    if (nothing(env)) return noted(env, "Naver shows no 시세 for it (neither 한국부동산원, KB nor 부동산뱅크 gives one), which is not a price of 0: naverland_trades has what it was sold for, naverland_listings what is asked");
    return env.ok ? { ...env, data: inWords(env.data) } : env;
  },
  async maintenance(raw, ctx) {
    const a = args<{ complex: number; pyeong: number }>("maintenance", raw); if (isEnv(a)) return a;
    const env = await forSize(ctx, a, (pyeong) => call(ctx, "/complex/maintenanceFee", { query: [["complexNumber", String(a.complex)], ["pyeongTypeNumber", String(pyeong)]] }));
    if (!env.ok) return env;
    // {} for a complex without one, and for a number that is none.
    if (!isRecord(env.data) || !(Number(env.data.yearMonthFee) > 0)) return orNoComplex(ctx, a.complex, noted(env, "네이버 부동산 has no 관리비 of this complex (a small one need not publish it): that of one home is in naverland_article (maintenance_fee)"), true);
    // Measured 2026-12-29: 264,614 for 59.98㎡, 374,986 for 84.99 and 583,134 for 132.17 of one complex are each 4,412 a ㎡.
    return noted(env, "관리비 in 원 a month, the complex's average per 전용㎡ times this size, so not the bill of one home; yearMonthFee is that of yearMonth, monthAverageFee of the months listed");
  },
  async tax(raw, ctx) {
    const a = args<{ complex: number; pyeong: number }>("tax", raw); if (isEnv(a)) return a;
    const of = (pyeong: number): Q => [["complexNumber", String(a.complex)], ["pyeongTypeNumber", String(pyeong)]]; let asked = a.pyeong;
    const env = await forSize(ctx, a, async (pyeong) => {
      asked = pyeong; const e = await call(ctx, "/complex/declaredValue/pyeongType", { query: of(pyeong) });
      return e.ok && isRecord(e.data) && Array.isArray(e.data.priceList) && e.data.priceList.length === 0 ? { ...e, data: [] } : e;
    });
    if (!env.ok) return env;
    if (nothing(env) || !isRecord(env.data)) return orNoComplex(ctx, a.complex, noted(env, "네이버 부동산 has no 공시가격 of this size: an 오피스텔 has none at all (its 기준시가 is the 국세청's: hometax.go.kr), and a building of this year none yet"), true);
    const { priceList, ...value } = env.data, tax = await call(ctx, "/complex/holdingTax", { query: of(asked) }), sum = taxOf;
    return noted({ ...env, data: { ...(withAmounts(value, { minPrice: 1, maxPrice: 1 }) as Record<string, unknown>), different_prices: Array.isArray(priceList) ? priceList.length : 0, holding_tax: tax.ok && isRecord(tax.data) ? { lowest: sum(tax.data.min), highest: sum(tax.data.max) } : { error: tax.error ?? "none given" } } },
      "minPrice and maxPrice are the lowest and highest 공시가격 (원) among the homes of this type on baseDate; 재산세 has 지방교육세 and 도시지역분 in it, 종합부동산세 the 농어촌특별세. The tax is Naver's estimate a year, not a bill: it is that of a 1세대 1주택 owner (공정시장가액비율 43 to 45%, the lower rates up to a 공시가격 of 9억, 종합부동산세 from 12억): who has more homes pays more, so say whose tax it is; age and years of holding, which lower the 종합부동산세, are not in it. The rules are those of 2026: from 2027 the 종합부동산세 takes off 14억 for an only home its owner lives in (12억 if not), for others 4억 and up to 5억 more by the share of the home lived in, and counts at least 70% of the rest instead of 60%, and the 43 to 45% of the 재산세 was set for 2026 only; so do not give this as the tax of 2027. " + CAP + ". One home by 동 and 호, with last year's 공시가격: naverland_home");
  },
  async home(raw, ctx) {
    const a = args<{ complex: number; home?: string }>("home", raw); if (isEnv(a)) return a;
    const id: [string, string] = ["complexNumber", String(a.complex)]; let villa = false, list = await call(ctx, "/complex/buildingList", { query: [id] });
    if (list.ok && nothing(list)) { villa = true; list = await call(ctx, "/complex/villa/buildingList", { query: [id] }); }
    if (!list.ok) return list;
    const buildings = Array.isArray(list.data) ? list.data.filter(isRecord) : [];
    if (buildings.length === 0) return orNoComplex(ctx, a.complex, noted(list, "네이버 부동산 lists no 동 of this complex: the 공시가격 of one home is at https://www.realtyprice.kr"), true);
    const plain = (s: unknown): string => String(s).replace(/^제/, "").replace(/동$/, ""), said = /^(?:(.+?)동\s*|(\S+?)[\s-]+)?(\S+?)호?$/.exec((a.home ?? "").trim()), block = said?.[1] ?? said?.[2], ho = said?.[3];
    const called = (n: unknown): string => { const s = plain(n); return /관$|타워$|[가-힣]차$/.test(s) ? s : `${s}동`; }, names = buildings.map((b) => called(b.name)).join(", ");
    if (a.home === undefined && !(villa && buildings.length === 1)) return bad([`give home, the 동 and 호 of one home, such as "${called(buildings[0]!.name)} 101호"; the 동 here: ${names}.`]);
    if (block === undefined && buildings.length > 1) return bad([`${String(a.home)} may be in any of ${buildings.length} buildings: give home with its 동, one of ${names}.`]);
    const building = block === undefined ? buildings[0]! : buildings.find((b) => plain(b.name) === plain(block)) ?? (buildings.length === 1 ? buildings[0]! : undefined);
    if (building === undefined) return bad([`no 동 "${String(block)}" here: ${names}.`]);
    const at: Q = [id, ["buildingNumber", String(building.number)]], env = await call(ctx, villa ? "/complex/villa/buildingHo" : "/complex/buildingHoList", { query: at });
    if (!env.ok) return env;
    const homes = Object.values(env.data as object ?? {}).flat().filter(isRecord).map((r) => ({ ...r, ho: String(r.hoName ?? r.areaName ?? "") }) as Record<string, unknown> & { ho: string }).filter((r) => r.hoNumber !== undefined && r.hoNumber !== null);
    const shape = (r: Record<string, unknown> & { ho: string }): Record<string, unknown> => {
      const v = isRecord(r.declaredValue) ? r.declaredValue : {}, now = Number(v.price) || null, last = Number(v.lastYearPrice) || null, market = Number(r.averageMarketPrice) || null;
      return { home: `${called(building.name)} ${r.ho}호`, ...(r.exclusiveSpace !== undefined ? { exclusive: r.exclusiveSpace } : {}), 공시가격: now, ...(now !== null ? { 공시가격_read: wonInWords(now) } : {}), base_date: v.baseDate ?? null, last_year: last, ...(now !== null && last !== null ? { change_percent: Math.round((now / last - 1) * 1000) / 10 } : {}), ...(villa ? { market_estimate: market, ...(market !== null ? { market_estimate_read: wonInWords(market) } : {}) } : {}) };
    };
    const about = `공시가격 in 원; null: none at Naver (https://www.realtyprice.kr has the official list)${villa ? "; market_estimate is the mean of the estimates of private companies that Naver shows for a 빌라, not a trade (KB's own: kbland_villa)" : ""}`;
    if (homes.length === 0) return bad([`Naver lists no homes of ${called(building.name)}: an 오피스텔 has no 공시가격 (its 기준시가 is the 국세청's: hometax.go.kr); that of any other home is at https://www.realtyprice.kr.`]);
    if (a.home === undefined) return noted({ ...env, data: homes.map(shape) }, about);
    const one = homes.find((r) => r.ho.replace(/호$/, "") === ho);
    if (one === undefined) return bad([`no home ${String(ho)}호 in ${called(building.name)}; the homes are ${homes.slice(0, 80).map((r) => r.ho).join(", ")}${homes.length > 80 ? ", ..." : ""}.`]);
    const tax = await call(ctx, "/complex/holdingTaxByHoName", { query: [...at, ["hoName", one.ho]] });
    // 래미안대치팰리스 has last year's for no home: an AI went on through two web searches to a guess in the news (2026-12-31).
    const lost = shape(one).last_year === null && !homes.some((r) => shape(r).last_year !== null) ? `; last_year: Naver has it for no home of ${called(building.name)}, so other homes here need not be tried; the official price of each past year is at https://www.realtyprice.kr (공동주택 공시가격, 공시기준일 검색: the user picks the address, 동 and 호 there)` : "";
    return noted({ ...env, data: { ...shape(one), holding_tax: tax.ok && isRecord(tax.data) && !nothing(tax) ? taxOf(tax.data) : null } }, `${about}${lost}; holding_tax is Naver's estimate of a year's tax for an owner of this home alone, not a bill (null: Naver gives none)${tax.ok && !nothing(tax) ? `. ${CAP}${typeof (shape(one) as Record<string, unknown>).change_percent === "number" ? ` (this home: ${String((shape(one) as Record<string, unknown>).change_percent)}%)` : ""}` : ""}`);
  },
  async around(raw, ctx) {
    const a = args<{ complex: number }>("around", raw); if (isEnv(a)) return a;
    const id = String(a.complex); let kind = "complex", plans = await call(ctx, "/complex/mapComplexSummaryInfo", { query: [["complexNumber", id]] });
    if (!plans.ok && String(plans.error).includes("has nothing under")) {
      const villa = await call(ctx, "/complex/mapVillaComplexSummaryInfo", { query: [["complexNumber", id]] });
      if (villa.ok) { kind = "villa"; plans = villa; }
    }
    if (!plans.ok) return plans;
    const info = isRecord(plans.data) ? plans.data.complexInfo ?? plans.data.villaInfo : undefined, name = isRecord(info) ? info.name : undefined;
    const rows = (v: unknown): Array<Record<string, unknown>> => (Array.isArray(v) ? v.filter(isRecord) : []);
    const [school, transit, dev] = [await call(ctx, "/education/complex/school", { query: [["complexNumber", id], ["itemType", kind]] }), await call(ctx, "/data-service/transport", { query: [["itemType", kind], ["itemId", id]] }), await call(ctx, `/development/${kind}`, { query: [["complexNumber", id]] })];
    // 래미안그레이튼2차 has 도곡초 here for 101 to 103동 alone; its 104 and 105동 go to 대도초, which Naver leaves out.
    const of = new Map<unknown, { all: boolean; dongs: string[] }>();
    if (school.ok && kind === "complex") for (const s of rows(school.data).slice(0, 4)) {
      const got = await call(ctx, "/education/complex/school/allocation-dongs", { query: [["complexNumber", id], ["schoolCode", String(s.code)], ["itemType", kind]] }), g = isRecord(got.data) ? got.data : undefined;
      if (got.ok && g !== undefined && typeof g.isAllBuildingAssigned === "boolean") of.set(s, { all: g.isAllBuildingAssigned, dongs: (Array.isArray(g.convertedBuildingNameGroups) ? g.convertedBuildingNameGroups.flat() : []).map(String) });
    }
    const part = [...of.values()].some((x) => !x.all);
    const t = isRecord(transit.data) ? transit.data : {}, d = isRecord(dev.data) ? dev.data : {}, unbegun = [...new Set(rows(d.railList).map((r) => String(r.railName)).filter((n) => /\(예정\)/.test(n)))];
    return noted({ ...plans, data: {
      name,
      elementary_school: school.ok ? rows(school.data).map((r) => ({ name: r.name, ...(of.has(r) ? { buildings: of.get(r)!.all ? "all" : of.get(r)!.dongs.map((x) => `${x.replace(/동$/, "")}동`).join(", ") } : {}), operation: r.operationType, distance_m: r.distance, walking_min: r.walkingMinute, students_per_class: r.studentsPerClassroom, students_per_teacher: r.studentsPerTeacher })) : { error: school.error },
      subway: transit.ok ? rows(t.subwayList).map((r) => { const lines = rows(r.typeList); return { station: r.stationName, lines: lines.map((l) => l.name), distance_m: lines[0]?.walkingDistance, walking_min: lines[0]?.walkingDuration }; }) : { error: transit.error },
      bus: transit.ok ? Object.fromEntries(rows(t.busList).map((r) => [String(r.typeName), Array.isArray(r.list) ? r.list.join(", ") : r.list])) : { error: transit.error },
      planned_rail: dev.ok ? rows(d.railList).map((r) => ({ station: r.stationName, line: r.railName, opens: r.openDate, distance_m: r.distance, walking_min: r.walkingTime })) : { error: dev.error },
      planned_areas: dev.ok ? rows(d.jiguList).map((r) => ({ name: r.name, kind: r.typeName, step: r.step, period: r.period })) : { error: dev.error },
    } }, [`elementary_school is the one Naver shows as assigned (the 교육지원청 decides; others near: kbland_schools)${part ? ", for the buildings (동) in `buildings` ONLY: the others of the complex have another school, which Naver may leave out and kbland_schools gives (배정동)" : ""}`, "an opening year of a planned line is a plan and often moves; an empty list: Naver shows none, which is not that none is planned (it lacked the 9호선 beside 미사강변푸르지오): richgosite_new_stations_and_projects({\"complex\": \"<동 and name>\"}) has what 리치고 lists within 1 km",
      // 위례신사선 is given for 2027 here at the end of 2026, when nothing of it had been begun.
      unbegun.length > 0 ? `${unbegun.join(", ")}: marked (예정), so not being built when Naver wrote it, and its year in opens can be long out of date: do not tell it as the opening year without looking at the news (kakao_search)` : undefined].filter(Boolean).join("; "));
  },
  async villa(raw, ctx) {
    const a = args<{ complex: number; nearby?: string; area?: number; within_m: number }>("villa", raw); if (isEnv(a)) return a;
    const id: [string, string] = ["complexNumber", String(a.complex)], summary = await call(ctx, "/complex/mapVillaComplexSummaryInfo", { query: [id] });
    if (!summary.ok) return String(summary.error).includes("has nothing under") ? bad([`${a.complex} is not a 빌라 of Naver's: an 아파트 or 오피스텔 goes with naverland_complex and naverland_trades; naverland_search gives the type (A05, A06, A07 are 빌라).`]) : summary;
    const types = await call(ctx, "/complex/villa/pyeongList", { query: [id] }), trades: Record<string, unknown> = {}, short: string[] = [];
    if (a.nearby !== undefined) {
      const info = isRecord(summary.data) && isRecord(summary.data.villaInfo) ? summary.data.villaInfo : {}, where = isRecord(info.address) && isRecord(info.address.coordinates) ? info.address.coordinates : {}, x = Number(where.xCoordinate), y = Number(where.yCoordinate);
      const sizes = types.ok && Array.isArray(types.data) ? types.data.filter(isRecord) : [];
      const type = [...sizes].sort((p, q) => (a.area !== undefined ? Math.abs(Number(p.exclusiveArea) - a.area) - Math.abs(Number(q.exclusiveArea) - a.area) : Number(q.householdCount) - Number(p.householdCount)))[0];
      if (!types.ok) return types;
      if (type === undefined || !(x > 0) || !(y > 0)) return bad(["Naver has no sizes or no place of this building, so nothing can be compared: datagokr_home_deals has every 매매, 전세 and 월세 of the 동."]);
      const up = a.within_m / 111_000, side = a.within_m / 88_000, near = await call(ctx, "/complex/villa/realPriceAround", { query: [id, ["pyeongTypeNumber", String(type.number)], ["tradeType", a.nearby], ["top", String(y + up)], ["bottom", String(y - up)], ["left", String(x - side)], ["right", String(x + side)], ["zoom", "16"]] });
      if (!near.ok) return near;
      const rows = (isRecord(near.data) && Array.isArray(near.data.aroundRealPriceList) ? near.data.aroundRealPriceList.filter(isRecord) : []).flatMap((b) => {
        const spot = isRecord(b.complexInfo) && isRecord(b.complexInfo.coordinatesDto) ? b.complexInfo.coordinatesDto : {}, away = Math.round(Math.hypot((Number(spot.xCoordinate) - x) * 88_000, (Number(spot.yCoordinate) - y) * 111_000));
        return (Array.isArray(b.realPriceList) ? b.realPriceList.filter(isRecord) : []).map((r) => { const p = isRecord(r.price) ? r.price : {}, won = Number(a.nearby === "A1" ? p.dealPrice : p.deposit);
          return { date: String(r.contractDate), distance_m: away, exclusive: r.exclusiveArea, floor: r.floor, built: String(r.completionYearMonth ?? "").slice(0, 4), ...(a.nearby === "A1" ? { price: won, price_read: wonInWords(won) } : { deposit: won, deposit_read: wonInWords(won), ...(a.nearby === "B2" ? { rent: p.monthlyRent } : {}), renewed: r.isRenewRequestRight }) }; });
      }).sort((p, q) => q.date.localeCompare(p.date));
      return noted({ ...near, data: { building: info.name, compared: { exclusive: type.exclusiveArea, built: String(info.useApprovalDate ?? "").slice(0, 4) }, rows } }, `the newest trades of 빌라 within ${a.within_m} m that Naver takes as like this one (전용 ${String(type.exclusiveArea)}㎡, near its age), at most ten, so not every trade there; distance_m 0 is this building itself; Naver does not name the others${rows.length === 0 ? ". None here: a larger within_m, up to 2000" : ""}`);
    }
    for (const [word, code] of [["매매", "A1"], ["전세", "B1"], ["월세", "B2"]] as const) {
      const e = await call(ctx, "/complex/villa/realPricePage", { query: [id, ["tradeType", code], ["page", "0"], ["size", "100"]] });
      if (!e.ok || !isRecord(e.data) || !Array.isArray(e.data.realPriceList)) { trades[word] = { error: e.error ?? "no list" }; continue; }
      if (Number(e.data.totalCount) > e.data.realPriceList.length) short.push(`the newest ${e.data.realPriceList.length} of ${String(e.data.totalCount)} ${word}`);
      trades[word] = e.data.realPriceList.filter(isRecord).map((r) => ({ date: r.tradeDate, exclusive: r.exclusiveSpace, floor: r.floor, ...(code === "A1" ? { price: r.dealPrice } : { deposit: r.deposit, ...(code === "B2" ? { rent: r.monthlyRent } : {}), term: r.contractTerm ?? null, renewed: r.isRenewRequestRight }), by: r.tradeCategory, ...(r.isCanceled === true ? { canceled: true } : {}) }));
    }
    return noted({ ...summary, data: { summary: inWords(summary.data), types: types.ok ? types.data : { error: types.error }, trades } },
      [`every reported trade of this building, newest first, amounts in 원, exclusive is the 전용면적 in ㎡; a 빌라 has few trades, so compare those of the same size and of its neighbours${short.length > 0 ? `; given: ${short.join(", ")}` : ""}`, `trades of like 빌라 around it: nearby: "매매" (or 전세, 월세)`, `공시가격 (which HUG goes by) and an estimate of each home: naverland_home({"complex": ${a.complex}})`, "now on sale: naverland_area_listings({near: \"<동>\", kinds: [\"빌라\"]})"].join("; "));
  },
  async ranking(raw, ctx) {
    const a = args<{ region?: string; by: string; months: number; trade: string }>("ranking", raw); if (isEnv(a)) return a;
    const place = a.region === undefined ? undefined : await divisionOf(ctx, a.region); if (place !== undefined && isEnv(place)) return place;
    // The site answers a 동, and a 시 of several 구, with an empty list, which reads as "nothing rose there". The 구 of such a 시 are asked one by one and put together.
    const numbers: string[] = [];
    if (place?.gus !== undefined) for (const g of place.gus) { const one = await divisionOf(ctx, g); if (isEnv(one) || one.gus !== undefined) return byGu(place.name, place.gus, "naverland_ranking"); numbers.push(one.number); }
    else if (place !== undefined) numbers.push(place.number);
    if (place !== undefined && !numbers.every((x) => /00000$/.test(x))) return { ...bad([`Naver ranks a 구, 군, 시 or 시·도, not one 동 (${place.name}); nothing was sent.`]), next_steps: [`naverland_ranking({"region": "${place.name.split(" ").slice(0, -1).join(" ")}", "by": "${a.by}", "months": ${a.months}})`, `Every complex of the 동 with the change of its KB시세: kbland_area_complexes({"region": "${place.name}", "sort": "${a.by === "fallen" ? "month_change_low" : "month_change"}"})`] };
    const traded = a.by === "traded", ask = (number?: string): Promise<Envelope> => call(ctx, `/complex/real-price/ranking/${traded ? "trade-quantity" : "price-gap"}`, { query: [["rankingMonthType", String(a.months)], ...(traded ? [] : [["rankingSortType", a.by === "fallen" ? "DECREASE_RATE" : "INCREASE_RATE"] as [string, string]]), ["rankingTradeType", a.trade], ...(number !== undefined ? [["legalDivisionNumber", number] as [string, string]] : [])] });
    const envs: Envelope[] = []; for (const x of numbers.length === 0 ? [undefined] : numbers) { const e = await ask(x); if (!e.ok) return e; envs.push(e); }
    const env = envs[0]!, rows = envs.flatMap((e) => (Array.isArray(e.data) ? e.data.filter(isRecord) : [])).map((r) => {
      const b = isRecord(r.complexRankingBaseInfo) ? r.complexRankingBaseInfo : {}, was = Number(r.beforePrice), is = Number(r.currentPrice);
      return { rank: b.rank, complexName: b.complexName, complexNumber: b.complexNumber, where: [b.city, b.division, b.sector].filter(Boolean).join(" "), ...(traded ? { trades: r.tradeQuantity } : { exclusive: r.exclusiveArea, before: was, before_read: wonInWords(was), now: is, now_read: wonInWords(is), change_percent: was > 0 ? Math.round((is / was - 1) * 1000) / 10 : null }) };
    }).filter((r, i, all) => all.findIndex((x) => JSON.stringify(x) === JSON.stringify(r)) === i);   // two types of one size come as the same row twice
    if (envs.length > 1) {
      const worth = (r: object): number => Number((r as Record<string, unknown>)[traded ? "trades" : "change_percent"] ?? 0);
      rows.sort((x, y) => (a.by === "fallen" ? worth(x) - worth(y) : worth(y) - worth(x))); rows.forEach((r, i) => { r.rank = i + 1; });
    }
    // One 구 or 시: the ministry tells which of the trades were of 분양권 (the first of 평택 in 2026-12, 103 trades, was nobody's home yet).
    const day = (back: number): string => new Date(ctx.now() + 9 * 3_600_000 - back * 86_400_000).toISOString().slice(0, 10), from = day(Math.round(a.months * 30.5)), months = Array.from({ length: a.months + 1 }, (_, i) => { const [y, m] = day(0).split("-").map(Number) as [number, number, number]; return new Date(Date.UTC(y, m - 1 - i, 1)).toISOString().slice(0, 7).replace("-", ""); });
    const marks = a.trade !== "A1" || rows.length === 0 || numbers.length === 0 || numbers.some((x) => /0{8}$/.test(x) && !/^36/.test(x)) ? undefined : await rightsSold(ctx, rows.map((r) => ({ name: String(r.complexName), where: r.where })), numbers.map(districtCode), months, from, day(0));
    if (marks !== undefined) rows.forEach((r, i) => { if (marks[i]! > 0) (r as Record<string, unknown>).presale_rights = marks[i]!; });
    const rights = a.trade === "A1" && rows.length > 0 ? `; ${rightsNote(marks, place?.name ?? "")}` : "";
    return noted({ ...env, data: rows }, [`${place === undefined ? "all of Korea" : place.name}${envs.length > 1 ? ` (the lists of its ${envs.length} 구 put together)` : ""}, ${a.trade === "A1" ? "매매" : "전세"} reported in the last ${a.months} month${a.months > 1 ? "s" : ""}`,
      rows.length === 0 ? "Naver gives none here: too few trades in these months (try months: 6)" : traded ? `a very high count can be one sale of a whole building (분양전환)${rights}` : a.trade === "B1" ? "NOT a rise of 전세 prices: each is the last contract of one size against the one before it, and a renewed contract (갱신, raised by 5% at most) or a public let stands far below a new one, so most of a large change is a new contract after a renewed one or the other way round. naverland_trades with the complexNumber marks the renewed ones (isRenew); compare the new ones only. The 전세 시세 of a region: naverland_region_trend, kbland_area_complexes" : `each is the last trade of one size against the one before it, not the 시세: a 직거래, a low floor or a long time between the two puts a complex here too, so look at its trades (naverland_trades with the complexNumber) before calling it a rise; datagokr_apt_moves compares the median of several trades instead${rights}`].join("; "));
  },
  async region_trend(raw, ctx) {
    const a = args<{ region: string; years: number; each?: string }>("region_trend", raw); if (isEnv(a)) return a;
    const place = /^(?:전국|대한민국|한국)$/.test(a.region.trim()) ? { name: "전국", number: "0000000000" } : await divisionOf(ctx, a.region); if (isEnv(place)) return place;
    if ("gus" in place && place.gus !== undefined) return byGu(place.name, place.gus, "naverland_region_trend");
    const of = (trade: string): Q => [["legalDivisionNumber", place.number], ["realEstateTypeCode", "A01"], ["offset", `P-${a.years}Y`], ["tradeType", trade]], weeks = new Map<string, { week: string; sale: number | null; lease: number | null; trades: number | null }>();
    const at = (r: Record<string, unknown>) => { const k = String(r.firstDayOfWeek); let w = weeks.get(k); if (w === undefined) { w = { week: k, sale: null, lease: null, trades: null }; weeks.set(k, w); } return w; };
    const sale = await call(ctx, "/legalDivision/pyeongPriceWeeklyList", { query: of("A1") }); if (!sale.ok) return sale;
    const lease = await call(ctx, "/legalDivision/pyeongPriceWeeklyList", { query: of("B1") }), count = await call(ctx, "/legalDivision/realTradeCountWeeklyList", { query: of("A1") });
    const list = (e: Envelope, v: unknown): Array<Record<string, unknown>> => (e.ok && Array.isArray(v) ? v.filter(isRecord) : []);
    for (const r of list(sale, sale.data)) at(r).sale = r.averagePyeongPrice === null ? null : Math.round(Number(r.averagePyeongPrice) / 10_000);
    for (const r of list(lease, lease.data)) at(r).lease = r.averagePyeongPrice === null ? null : Math.round(Number(r.averagePyeongPrice) / 10_000);
    for (const r of list(count, isRecord(count.data) ? count.data.weeklyCounts : undefined)) at(r).trades = Number(r.tradeCount);
    const all = [...weeks.values()].sort((x, y) => x.week.localeCompare(y.week)), each = a.each ?? (a.years > 1 ? "month" : "week"), months = new Map<string, { month: string; sale: number | null; lease: number | null; trades: number | null }>();
    for (const w of all) { const m = w.week.slice(0, 7), had = months.get(m); months.set(m, { month: m, sale: w.sale ?? had?.sale ?? null, lease: w.lease ?? had?.lease ?? null, trades: w.trades === null ? had?.trades ?? null : (had?.trades ?? 0) + w.trades }); }
    const rows = (each === "month" ? [...months.values()] : all).filter((r) => r.sale !== null || r.lease !== null || r.trades !== null);
    // 수성구 "fell" from 1,915 to 1,460 in one week of October 2026 and stayed there, 광주 남구 rose by half in another: the 매물 changed, the prices did not (부동산원: 수성구 +0.13% in those months).
    const leaps = (["sale", "lease"] as const).flatMap((k) => { const known = all.filter((w) => w[k] !== null); return known.flatMap((w, i) => { const was = known[i - 1]?.[k]; return was !== undefined && was !== null && Math.abs(w[k]! / was - 1) >= LEAP ? [{ k, week: w.week, was, is: w[k]!, by: Math.abs(w[k]! / was - 1) }] : []; }); }).sort((x, y) => y.by - x.by);
    const leapt = leaps.length === 0 ? [] : [`NOT a rise or fall of prices: ${leaps.slice(0, 4).map((l) => `${l.k === "sale" ? "매매" : "전세"} ${l.was} to ${l.is} in the week of ${l.week}`).join(", ")}${leaps.length > 4 ? ` and ${leaps.length - 4} more such weeks` : ""}: so much in one week is other 매물 being listed, so do not compare before and after it. How prices moved: kbland_region_price({"region": "${place.name}"${/0{5}$/.test(place.number) && !/0{8}$/.test(place.number) ? ', "by": "시군구"' : ""}}) (the last month), kbland_series or rone_data (over time)`];
    return noted({ ...sale, data: rows }, [`아파트 of ${place.name}; sale and lease are the average asking price (호가 of the 매물 at Naver, not trades nor 시세) in 만원 per 평 of the 공급면적, 매매 and 전세`, "trades counts the 매매 by the day of the contract, up to 15 in 100 fewer in a month than the ministry has (노원구, 분당구 in 2026), so for how many were sold: datagokr_apt_volume; the last four weeks or so are not all reported yet, and a sale of a whole building shows as a jump", ...leapt,
      ...[["전세", lease], ["trades", count]].flatMap(([k, e]) => ((e as Envelope).ok ? [] : [`${k as string} is missing: ${String((e as Envelope).error)}`]))].join("; "));
  },
  async area_listings(raw, ctx, read = STEP_READ) {
    if (raw.with_lease === true) {
      const t = raw.trade; if (Array.isArray(t) && t.some((x) => !/^(?:A1|매매)$/.test(String(x))) && t.join() !== "A1,B1") return bad(["with_lease is of 매물 for sale (the lease their buyer takes over): trade: [\"매매\"]. Nothing was sent."]);
      // "노원구에서 전세 끼고": flats were opened one by one for minutes, and few of them say their lease; the 갭 of every complex is one call.
      const flats = (Array.isArray(raw.kinds) ? raw.kinds : ["A01"]).every((k) => /^(?:A01|A04|B01|아파트|재건축|분양권)$/.test(String(k))), where = typeof raw.near === "string" ? raw.near : undefined;
      if (flats && !(Array.isArray(raw.says) && raw.says.length > 0)) return { ...bad([`few 매물 of 아파트 say their 전세, so for buying with a 전세 (갭투자) choose the complexes by 갭 first, all of a 구 in one call: kbland_area_complexes({"region": "${where ?? "<구 or 동>"}", "sort": "gap"}) (매매시세, 전세시세, 갭, 전세가율; gap_max in 만원). Then the 매물 sold with a tenant: this tool with says: ["안고", "세입자"] and with_lease: true. Nothing was sent.`]),
        next_steps: [`kbland_area_complexes({"region": "${where ?? "<구 or 동>"}", "sort": "gap", "households_min": 300})`, `naverland_area_listings({"near": "${where ?? "<구 or 동>"}", "kinds": ["아파트"], "trade": ["매매"], "says": ["안고", "세입자"], "with_lease": true})`, "Tell the user that in a 토지거래허가구역 a home cannot be bought with its tenant left in: the 구청 says whether it is one."] };
      return withLease(await handlers.area_listings!({ ...raw, with_lease: false, trade: ["A1"], lines: true, size: Math.min(Number(raw.size) || LEASES, LEASES) }, ctx, STEP_READ / 2), ctx);   // the pages of the 매물 take as long again
    }
    const a = args<Partial<Box> & Partial<Limits> & { near?: string; within_m?: number; trade: string[]; kinds: string[]; says: string[]; building_min?: number; building_max?: number; step: string[]; sort: string; size: number; brief: boolean; lines?: boolean; cursor?: string }>("area_listings", raw); if (isEnv(a)) return a;
    const says = a.says.map((w) => w.trim()).filter((w) => w !== ""), built = a.building_min !== undefined || a.building_max !== undefined, picks = says.length > 0 || built;
    if (built && (a.building_min ?? 0) > (a.building_max ?? Infinity)) return bad([`building_min (${a.building_min}) is more than building_max (${a.building_max}); nothing was sent.`]);
    if (picks && a.step.length > 0) return bad([`${says.length > 0 ? "says" : "building_min"} and step each read many 매물 and choose among them: give one of the two; nothing was sent.`]);
    if (a.step.length > 0) {
      // The default is filled in before this, so the default kinds are "none given".
      const given = a.kinds.join() !== (INPUTS.area_listings!.kinds!.default as string[]).join();
      if (given && a.kinds.some((k) => k !== "F01")) return bad([`step is the 사업단계 of a 재개발 구역 (kinds: ["재개발"]) and says nothing of ${a.kinds.filter((k) => k !== "F01").join(", ")}. For the 재건축 of an 아파트: kbland_search, then kbland_redevelopment. Nothing was sent.`]);
      a.kinds = ["F01"];
    }
    const limits = limitsOf(a); if (isEnv(limits)) return limits;
    // The site drops a limit that is not of the trade asked for: 매매 with a deposit_max brought all 2,761 매물 of 마포구.
    const of = { price: ["A1"], deposit: ["B1", "B2", "B3"], rent: ["B2", "B3"] } as const, idle = a.trade.length === 0 ? [] : MONEY_KEYS.filter((k) => a[k] !== undefined && !a.trade.some((t) => (of[k.split("_")[0] as keyof typeof of] as readonly string[]).includes(t)));
    if (idle.length > 0) return bad([`${idle.join(", ")} says nothing of ${a.trade.map((t) => ({ A1: "매매", B1: "전세", B2: "월세", B3: "단기임대" } as Record<string, string>)[t] ?? t).join(", ")}: price is of 매매, deposit of 전세 and 월세, rent of 월세. Nothing was sent.`]);
    if (a.near === undefined && (a.left === undefined || a.right === undefined || a.top === undefined || a.bottom === undefined)) return bad(["say where: near (a station, 동, school or complex by name) or the box left, right, top, bottom; nothing was sent."]);
    if (a.near === undefined && (a.left! >= a.right! || a.bottom! >= a.top!)) return bad(["the box needs left < right and bottom < top; nothing was sent."]);
    if (!listSizeOk(a.size)) return bad([`size is 1 to ${MOST} (got ${a.size}); nothing was sent.`]);
    const byArea = a.area_min !== undefined || a.area_max !== undefined, land = a.kinds.filter((k) => BY_LAND.has(k));
    if (byArea && land.length > 0 && land.length < a.kinds.length) return bad([`an area goes by the 대지면적 for ${land.join(", ")} (단독, 전원주택, 건물, 공장, 토지...) and by the 전용면적 for the other kinds: ask for the two in two calls, or for the size of the building with building_min and building_max; nothing was sent.`]);
    const goes = byArea && land.length > 0 ? "area_min and area_max go by the 대지면적 (land) of these kinds, as most have no 전용면적; building_min and building_max go by the 연면적 of the building" : "";
    const cur = readCursor(a.cursor); if (isEnv(cur)) return cur;
    // 서울 was taken for 서울역 (0 매물 told of a city), 대구시 for its 중구 and 경기도 for 수원시 장안구.
    const near = a.near?.trim().replace(/\s*(?:근처|주변|인근)$/, "") ?? "", city = cityOf(near);
    if (TOO_WIDE.test(near)) return bad([`${near} is too wide for the site's map: ask for one 시, 군 or 구 at a time ("성남시", "수원시"), or for 서울 or a 광역시 whole. Nothing was sent.`]);
    if (city !== undefined && (picks || a.step.length > 0)) return bad([`${says.length > 0 ? "says" : built ? "building_min" : "step"} reads every 매물 of a place, too many in the whole of ${near}: ask for one 구 at a time${a.step.length > 0 ? `; the 구역 of the whole city at a 사업단계: naverland_redevelopment_areas({"near": "${near}", "step": ${JSON.stringify(a.step)}})` : ""}. Nothing was sent.`]);
    if (city !== undefined && a.cursor !== undefined) return bad([`the whole of ${near} has no next page: narrow the conditions, or ask for one 구, which has. Nothing was sent.`]);
    const place = a.near === undefined || city !== undefined ? undefined : await placeOrSpot(ctx, a.near); if (place !== undefined && isEnv(place)) return place;
    // "양평군" with 8000 looked at a square in its middle with part of 여주 in it, 119 of its 267 lots of land.
    const wideName = a.within_m !== undefined && city === undefined && a.step.length === 0 && /[시군구]$/.test(near) && place?.area !== undefined; if (wideName) delete a.within_m;
    // 수원시 has four 구, and the first of them was given for the whole.
    const town = place !== undefined && a.within_m === undefined && a.step.length === 0 && /[시군]$/.test(near) ? regionsNamed(near) : [], byGus = town.length > 1 && !picks && a.cursor === undefined && town.every((r) => r.name.startsWith(`${near.split(/\s+/).at(-1)!} `));
    const gus = city !== undefined ? regionsNamed(city.key) : byGus ? town : [];
    const filter = { tradeTypes: a.trade, realEstateTypes: a.kinds.includes("C02") ? [...new Set([...a.kinds, ...VILLA])] : a.kinds, ...NO_FILTER, ...limits, ...(land.length > 0 ? { filtersExclusiveSpace: false } : {}) };
    if (gus.length > 0) {
      const numbers = gus.map((r) => `${r.code}00000`), byMap = city !== undefined && BY_MAP.has(city.key), tiles = byMap ? tilesOf(city.box) : numbers;
      return listed(await overCity(ctx, near, tiles, numbers, a.size, a.sort, (part, articlePagingRequest) => !byMap
        ? call(ctx, BY_DISTRICT, { body: { filter: { ...filter, legalDivisionNumbers: [numbers[part]!], legalDivisionType: "GUN" }, articlePagingRequest } })
        : call(ctx, "/article/boundedArticles", { body: { filter: { ...filter, legalDivisionNumbers: numbers, legalDivisionType: "GUN" }, boundingBox: tiles[part], precision: 13, userChannelType: "PC", articlePagingRequest } }), byMap ? undefined : gus.map((r) => (city === undefined ? r.name : `${city.key} ${r.name}`)),
      [city !== undefined && a.within_m !== undefined ? "within_m was left out: it goes with a place such as a 동 or a station" : wideName ? `within_m was left out: ${near} is searched whole, without its neighbours` : undefined, inPyeong(a), goes, loansUnsaid(a), postedEach(a.kinds), parkingSaid(a), soldRights(a.kinds, a.trade, typeof a.near === "string" ? a.near : undefined)].filter(Boolean).join("; ")), a.lines === true ? "lines" : a.brief, a.sort);
    }
    // A district by name is that district, not a circle around its middle; several 동 of one name go by the box, which holds them.
    const whole = a.within_m === undefined && a.step.length === 0 ? place?.area ?? (town.length === 1 ? { numbers: [`${town[0]!.code}00000`], type: "GUN", names: [`${town[0]!.province} ${town[0]!.name}`] } : undefined) : undefined, alone = whole !== undefined && single(whole.numbers);
    const box: Box = place === undefined ? { left: a.left!, right: a.right!, top: a.top!, bottom: a.bottom! } : around(place, whole !== undefined ? 8000 : a.within_m ?? place.reach);
    const zoom = zoomFor(box); if (zoom === undefined) return bad(["the box is too large: at most 16 km from side to side, as the site leaves out what is farther; a 시, 군 or 구 whole goes by its name (near: \"파주시\"), any other place by several boxes. Nothing was searched."]);
    const got = noted(await gather(a.step.length > 0 || picks ? read : a.size, cur, (size, at) => call(ctx, alone ? BY_DISTRICT : "/article/boundedArticles", { body: {
      filter: { ...filter, ...(whole !== undefined ? { legalDivisionNumbers: whole.numbers, legalDivisionType: whole.type } : {}) },
      ...(alone ? {} : { boundingBox: box, precision: zoom, userChannelType: "PC" }),
      articlePagingRequest: { size, articleSortType: a.sort, ...at },
    } })), [inPyeong(a), loansUnsaid(a), postedEach(a.kinds), parkingSaid(a), soldRights(a.kinds, a.trade, whole?.names[0])].filter(Boolean).join("; ") || undefined), sized = built ? ofBuilding(got, a.building_min ?? 0, a.building_max ?? Infinity, a.size, says.length === 0) : got, env = says.length > 0 ? thatSay(sized, says, a.size) : sized;
    if (a.step.length > 0) return listed(atSteps(place === undefined ? env : noted(env, `within ${a.within_m ?? place.reach} m of ${place.name}`), a.step, a.size), a.lines === true ? "lines" : a.brief, a.sort);
    // 부천시 with words of the 중개사 was searched in 원미구 alone, its first.
    const gusOf = /시$/.test(near) ? regionsNamed(near).filter((r) => r.name.includes(" ")) : [], missed = whole !== undefined && gusOf.length > 1 ? gusOf.map((r) => r.name).filter((g) => !whole.names.some((w) => w.endsWith(g))) : [];
    if (whole !== undefined) return listed(noted(env, `${goes ? `${goes}; ` : ""}${missed.length > 0 ? `NOT the whole of ${near}: ask again for ${missed.map((g) => `near: "${g}"`).join(", ")}; ` : ""}${wideName ? "within_m was left out; " : ""}only 매물 in ${whole.names.join(" and ")}; with its neighbours: within_m${place!.others.length > 0 ? `; other places of this name: ${place!.others.join(", ")}` : ""}`), a.lines === true ? "lines" : a.brief, a.sort);
    return listed(place === undefined ? noted(env, goes) : noted(env, `${goes ? `${goes}; ` : ""}within ${a.within_m ?? place.reach} m (a square; a few just outside it are counted too) of ${place.name}${/[동구읍면리가시군도]$/.test(place.name) ? " (its middle): its neighbours are in it too, and a large one is not whole (within_m, up to 8000); representativeArticleInfo.address.sector names the 동 of each" : ""}${place.others.length > 0 ? `; other places of this name: ${place.others.join(", ")}` : ""}`), a.lines === true ? "lines" : a.brief, a.sort);
  },
  async redevelopment_areas(raw, ctx) {
    const a = args<{ near: string; step: string[]; within_m?: number; size: number }>("redevelopment_areas", raw); if (isEnv(a)) return a;
    if (a.size < 1 || (a.within_m !== undefined && a.within_m < 100)) return bad(["size is 1 to 400 and within_m 100 to 8000; nothing was sent."]);
    const near = a.near.trim(), city = cityOf(near);
    if (TOO_WIDE.test(near)) return bad([`${near} is too wide for the site's map: ask for one 시, 군 or 구 at a time ("성남시", "수원시"), or for 서울 or a 광역시 whole. Nothing was sent.`]);
    if (city !== undefined && a.within_m !== undefined) return bad([`within_m goes with a place such as a 동 or a station; ${near} is searched whole without it. Nothing was sent.`]);
    const place = city === undefined ? await placeOrSpot(ctx, near) : undefined; if (place !== undefined && isEnv(place)) return place;
    const word = near.split(/\s+/).at(-1)!, town = /[시군]$/.test(word) && a.within_m === undefined;
    const boxes = city !== undefined ? tilesOf(city.box) : town ? tilesOf(around(place!, 15_900)) : [around(place!, a.within_m ?? (place!.area !== undefined ? 8000 : place!.reach))];
    const by = new Map<number, Record<string, unknown>>(); let why: string | undefined, last: Envelope | undefined, read = 0;
    for (const box of boxes) {
      const env = await call(ctx, "/complex/redevelopmentArea/markers", { body: { filter: { realEstateTypes: ["F01"], tradeTypes: ["A1", "B1", "B2"] }, boundingBox: box, precision: zoomFor(box) ?? 13, userChannelType: "PC" } });
      if (!env.ok) { if (last === undefined) return env; why = String(env.error ?? "no answer"); break; }
      last = env; read++;
      const inBox = (r: Record<string, unknown>): boolean => { const c = r.coordinates; return isRecord(c) && Number(c.xCoordinate) >= box.left && Number(c.xCoordinate) <= box.right && Number(c.yCoordinate) >= box.bottom && Number(c.yCoordinate) <= box.top; };
      for (const r of isRecord(env.data) && Array.isArray(env.data.pins) ? env.data.pins.filter(isRecord) : []) if (inBox(r)) by.set(Number(r.redevelopmentAreaNumber), r);
    }
    const all = [...by.values()], where = (r: Record<string, unknown>): string => String(r.legalDivisionName ?? "");
    // The 동, 구 or 시 itself where the word is one; else all that is around the place.
    const named = place?.area?.names, isIn = (r: Record<string, unknown>): boolean => city !== undefined ? where(r).startsWith(`${city.says} `) : a.within_m !== undefined ? true : town ? where(r).split(" ").includes(word) : named !== undefined ? named.some((n) => where(r) === n || where(r).startsWith(`${n} `)) : true;
    const here = all.filter(isIn), stepOf = (r: Record<string, unknown>): string => String(r.businessStep ?? "").replace("처분계획", "처분") || "not given", counts = new Map<string, number>();
    for (const r of here) counts.set(stepOf(r), (counts.get(stepOf(r)) ?? 0) + 1);
    const order = (s: string): number => (STEPS.includes(s) ? STEPS.indexOf(s) : STEPS.length), low = (r: Record<string, unknown>): number | undefined => { const t = isRecord(r.articlePriceByTradeType) ? r.articlePriceByTradeType.A1 : undefined, d = isRecord(t) ? t.dealPrice : undefined; return isRecord(d) && typeof d.min === "number" ? d.min : undefined; };
    const fit = here.filter((r) => a.step.length === 0 || a.step.includes(stepOf(r))).sort((x, y) => order(stepOf(y)) - order(stepOf(x)) || where(x).localeCompare(where(y)));
    const rows = fit.slice(0, a.size).map((r) => ({ area: r.redevelopmentAreaNumber, name: r.name, where: where(r), step: stepOf(r), households: Number(r.totalHouseholdNumber) || null, cheapest_sale_won: low(r) ?? null }));
    // 노량진8 is on the map twice, at two stages; 우암제1구역 and 우암1 with the same 2,482 households are one project too.
    const twice = new Map<string, Array<Record<string, unknown>>>();
    for (const r of here) { const gu = where(r).split(" ").slice(0, -1).join(" "), n = Number(r.totalHouseholdNumber), key = [...twice].find(([, l]) => l.some((x) => where(x).split(" ").slice(0, -1).join(" ") === gu && (x.name === r.name || (n >= 100 && Number(x.totalHouseholdNumber) === n))))?.[0] ?? String(r.redevelopmentAreaNumber); twice.set(key, [...(twice.get(key) ?? []), r]); }
    const doubled = [...twice.values()].filter((l) => l.length > 1).map((l) => `${[...new Set(l.map((r) => String(r.name)))].join(" = ")} (${l.map(stepOf).join(", ")})`);
    // Compared on 2026-12-30: 이문4 at 조합설립인가 here and at 관리처분인가 in the city's list, 흑석9 at 관리처분인가 and at 착공; 전농8 and 전농12 are only there.
    const gus = [...new Set(here.map(where).filter((w) => w.startsWith("서울시 ")).map((w) => w.split(" ")[1]!))], code = gus.length === 1 ? REGIONS.find((r) => r.province === "서울특별시" && r.name === gus[0])?.code : undefined;
    const stage = a.step.length === 1 ? ({ 조합설립인가: 150, 사업시행인가: 160, 관리처분인가: 170, 착공및분양: 190 } as Record<string, number>)[a.step[0]!] : undefined;
    const cityGus = (metro: string): string[] => [...new Set([...here.map(where), ...(place === undefined ? [] : [place.name])].filter((w) => w.startsWith(`${metro} `)).map((w) => w.split(" ")[1]!).filter(Boolean))].concat(city?.says === metro && here.length === 0 ? [metro] : []);
    const busan = cityGus("부산시"), incheon = cityGus("인천시");
    // 경기도 keeps one of its own too, with the day of each 인가 (378 of them on 2026-12-30, 부천 41 where Naver has fewer).
    const sis = [...new Set([...here.map(where), ...(place === undefined ? [] : [place.name])].filter((w) => w.startsWith("경기도 ")).map((w) => w.split(" ")[1]!))].filter((w) => /[시군]$/.test(w));
    const ownList = gus.length + busan.length + incheon.length + sis.length > 0;
    const late = a.step.length === 1 ? ({ 조합설립인가: "조합설립", 사업시행인가: "사업시행", 관리처분인가: "관리처분", 이주및철거: "관리처분", 착공및분양: "착공" } as Record<string, string>)[a.step[0]!] : undefined;
    const said = city !== undefined ? `${near} whole` : a.within_m !== undefined || (named === undefined && !town) ? `within ${a.within_m ?? place!.reach} m of ${place!.name}` : town ? `${word} (what lies within 16 km of ${place!.name})` : named!.join(" and ");
    return noted({ ...last!, data: { total: fit.length, by_step: Object.fromEntries([...counts].sort((x, y) => order(x[0]) - order(y[0]))), rows } }, [
      `재개발 and 재건축 구역 Naver has on its map, ${said}${a.step.length > 0 ? `: ${fit.length} of ${here.length} are at ${a.step.join(", ")}` : ""}. by_step counts all ${here.length}`,
      "step is the stage Naver names, which can be behind the 구청's own",
      gus.length > 0 ? `for Seoul the city's own list is newer and has more of them (이문4 was a stage further there): read_url({"url": "https://cleanup.seoul.go.kr/cleanup/bsnssttus/lscrMainIndx.do?${code !== undefined ? `scupBsnsSttus.signguCode=${code}&` : ""}${stage !== undefined ? `scupBsnsSttus.bsnsProgrsSttusCode=${stage}&` : ""}pageSize=${code !== undefined ? 300 : 1500}", "table": "진행단계"})` : undefined,
      busan.length > 0 ? busanList(busan) : undefined, incheon.length > 0 ? incheonList(incheon, a.step.length === 1 ? a.step[0] : undefined) : undefined,
      // Looked up on 2026-12-31: of 39, 11, 84, 13 and 41 구역 in the lists of these five none is a 선도지구, and Naver leaves their stage empty.
      sis.some((x) => ["성남시", "고양시", "안양시", "군포시", "부천시"].includes(x)) ? "the 구역 of the 1기 신도시 (분당, 일산, 평촌, 산본, 중동: 선도지구, 특별정비구역) are NOT in 경기도's list, and Naver names no stage for the few it has: not given or missing here does not mean that nothing goes on. Their stage is in the 시's own 고시 and the news: look there and give the date" : undefined,
      sis.length > 0 && ctx.usable("gyeonggi") ? `경기도's own list has the 재개발 and 재건축 with the day of each 인가: gyeonggi_data({"service": "GenrlimprvBizpropls", ${sis.length === 1 ? `"sigun": "${sis[0]!}", ` : ""}"rows": 1000, "where": {${late !== undefined ? `"BIZ_STEP_NM": "${late}"` : `"BIZ_STEP_NM": ["조합설립", "사업시행", "관리처분", "착공"]`}}, "fields": ["SIGUN_NM", "IMPRV_ZONE_NM", "BIZ_TYPE_NM", "LOCPLC_ADDR", "BIZ_STEP_NM", "BIZ_IMPLMTN_CONFMTN_DE", "MANAGE_DISPOSIT_CONFMTN_DE", "STRCONTR_DE", "BIZ_IMPLMTN_HSHLD_CNT_TOTSUM"]})` : undefined,
      "a 구역 past 이주및철거 or 착공 has had its 관리처분인가 before", "households is null and cheapest_sale_won (원, lowest asking price of a 매매 there) is null where the site gives none",
      doubled.length > 0 ? `the site has ${doubled.length} twice, by name or by the same households, so count each once and go by its later stage: ${doubled.slice(0, 12).join("; ")}${doubled.length > 12 ? "; ..." : ""}` : undefined,
      // 수성구 on 2026-12-31: one here, 15 complexes at KB, and more than twenty in the 구청's table.
      here.length > 0 && ownList === false ? `NOT ALL of them: outside 서울, 경기, 인천 and 부산 this map has only a few. The 아파트 that are being rebuilt: kbland_area_complexes({"region": "${near}", "rebuilding": true}), then kbland_redevelopment for the stage of each; every 구역 with the day of each 인가 is in the 정비사업 추진현황 table on the 구청's or 시's own site (a web search finds it, read_url reads the Excel or HWP)` : undefined,
      here.length === 0 ? `none here does not mean no 재건축: the 아파트 that are rebuilt are mostly not on this map. For them: kbland_area_complexes({"region": "${near}", "rebuilding": true}), then kbland_redevelopment for the stage of each` : undefined,
      `one 구역 with its 매물: naverland_redevelopment({"area": <area>})`, fit.length > rows.length ? `the first ${rows.length} are given (size)` : undefined,
      why !== undefined ? `NOT WHOLE: ${read} of ${boxes.length} parts of the map were read, then: ${why}` : undefined,
      city === undefined && place!.others.length > 0 ? `other places of this name: ${place!.others.join(", ")}` : undefined].filter(Boolean).join("; "));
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
    const late = `businessStep is what Naver has, and can be years behind (이문4: 조합설립인가 here, 관리처분인가 since 2024): before naming the stage look at ${/서울/.test(JSON.stringify(info.data)) ? "the city's list, " + 'read_url({"url": "https://cleanup.seoul.go.kr/cleanup/bsnssttus/lscrMainIndx.do?scupBsnsSttus.signguCode=<first five digits of the 구\'s code>&pageSize=300", "table": "진행단계"}), ' : /부산/.test(JSON.stringify(info.data)) ? 'the city\'s list, read_url({"url": "https://dynamice.busan.go.kr/view.do?no=273&sw=<its name, 우동3>"}) (no=274 for 재건축), ' : /인천/.test(JSON.stringify(info.data)) ? `the city's list (${incheonList([])}), ` : "the 구청's notices "}or at what the 매물 say (이주, 철거, 입주권)`;
    return told({ ...noted(info, late), data: { info: info.data, listing_stats: stats.ok ? stats.data : { error: stats.error }, listings } }, rows, a.brief);
  },
  async what_residents_say(raw, ctx) {
    const a = args<{ complex: number; about?: string[]; residents_only: boolean; sort: string; replies_of?: number; cursor?: string }>("what_residents_say", raw); if (isEnv(a)) return a;
    // Who wrote it (nickname, picture, profile) is left out: only what was said and whether Naver checked that they live there.
    // A post without a title gets the start of its text as one.
    const flat = (v: unknown): string => String(v ?? "").replace(/\s+/g, " ").trim(), ownTitle = (x: Record<string, unknown>): unknown => flat(x["plainContent"]).startsWith(flat(x["title"]).replace(/\s*\.{3}$/, "")) ? undefined : x["title"];
    const said = (x: Record<string, unknown>): Record<string, unknown> => ({
      id: x["id"], date: String(x["registrationDateTime"] ?? "").slice(0, 10), title: ownTitle(x), text: x["plainContent"], topic: TOPICS[String(x["topic"])] ?? x["topic"],
      checked_by_naver: Array.isArray(x["myHouseAuths"]) && x["myHouseAuths"].length > 0 ? x["myHouseAuths"].filter(isRecord).map((h) => h["authType"] === "RESIDENT" ? "lives there" : h["authType"] === "OWNER" ? "owns a home there" : h["authType"]).join(", ") : undefined,
      likes: x["likeCount"], dislikes: x["dislikeCount"], replies: x["replyCount"], views: x["viewCount"],
    });
    const OPINION = "What unnamed people wrote, not facts: many posts are about prices, by owners who want them up and buyers who want them down; for how it is to live there go by several posts that say the same, and by those with checked_by_naver";
    if (a.replies_of !== undefined) {
      const env = await call(ctx, "/community/posts/replies", { query: [["postId", String(a.replies_of)], ["size", "20"]] });
      const list = isRecord(env.data) && Array.isArray(env.data["list"]) ? env.data["list"].filter(isRecord) : undefined;
      return !env.ok ? env : list === undefined ? noted(env, "The site gave no list of answers") : { ...env, data: { replies_of: a.replies_of, rows: list.map(said) }, note: OPINION };
    }
    const words = (a.about ?? []).map((w) => w.trim()).filter((w) => w !== "");
    let cursor = a.cursor, env: Envelope | undefined, read = 0, more = true; const rows: Record<string, unknown>[] = [];
    for (let page = 0; page < (words.length > 0 ? 5 : 1) && more; page++) {
      const got = await call(ctx, "/community/posts/by-complex", { query: [["complexNumber", String(a.complex)], ["sort", a.sort], ["authenticatedOnly", String(a.residents_only)], ["size", "20"], ...(cursor !== undefined ? [["pageToken", cursor] as [string, string]] : [])] });
      // A later page that fails leaves the posts read so far; the first is the answer.
      if (!got.ok) { if (env === undefined) return got; break; }
      env = got; const d = isRecord(got.data) ? got.data : {}, list = Array.isArray(d["list"]) ? d["list"].filter(isRecord) : [];
      read += list.length; rows.push(...list.map(said).filter((x) => words.length === 0 || words.some((w) => `${x["title"]} ${x["text"]}`.includes(w))));
      more = d["hasNextPage"] === true && typeof d["nextPageToken"] === "string"; cursor = more ? String(d["nextPageToken"]) : undefined;
    }
    if (env === undefined) return bad(["nothing was read"]);
    if (read === 0) return orNoComplex(ctx, a.complex, noted({ ...env, data: { rows: [] } }, a.residents_only ? "Nobody who proved to live here wrote on Naver: residents_only: false gives what others wrote" : "Nobody wrote of this complex on 네이버페이 부동산: a web search of its name with 살기, 후기 or 단점 finds blogs and cafes"), true);
    return { ...env, data: { rows, posts_read: read, ...(cursor !== undefined ? { next_cursor: cursor } : {}) }, note: [
      words.length > 0 ? `${rows.length} of the ${read} posts read have ${words.join(" or ")}${more ? "; cursor: next_cursor reads older ones" : "; these were all posts there are"}` : more ? `The ${a.sort === "POPULAR" ? "most liked" : "newest"} ${read}: cursor: next_cursor gives the next 20` : undefined,
      OPINION, "호갱노노 has many more, summed up by topic (주차, 소음, 학군): hogangnono_residents_say, which needs the user signed in there"].filter(Boolean).join(". ") };
  },
  async realtors(raw, ctx) {
    const a = args<{ complex: number; page: number; size: number }>("realtors", raw); if (isEnv(a)) return a;
    if (!sizeOk(a.size)) return bad([`size is 1 to 50 (got ${a.size}); nothing was sent.`]);
    const env = await call(ctx, "/realtor/list", { query: [["complexNumber", String(a.complex)], ["orderType", "ARTICLE_COUNT_ORDER_DESC"], ["pageSize", String(a.size)], ["pageNumber", String(a.page)]] });
    if (env.ok && Array.isArray(env.data) && env.data.length === 0 && a.page === 0) return orNoComplex(ctx, a.complex, env, true);
    // The site gives the page and no count: a full page is all that tells that others may follow.
    const full = Array.isArray(env.data) && env.data.length >= a.size ? `${env.data.length} 중개사, as many as were asked for: there may be more, page: ${a.page + 1} gives the next` : undefined;
    return env.ok ? { ...env, note: [env.note, full, "articleCount counts all the 매물 of the office, in every complex (the same numbers come for any of its complexes), so it does not say how many it has here"].filter(Boolean).join("; ") } : env;
  },
};

/** The boards of 네이버페이 부동산's community. */
const TOPICS: Readonly<Record<string, string>> = { LIVING: "생활", TRADE_MOVE: "매매·이사", MARKET_POLICY: "시세·정책", REDEVELOPMENT: "재건축·재개발", FREE_TALK: "자유" };

const DESCRIPTIONS: Record<string, string> = {
  what_residents_say: "What people write about living in a complex (주민 이야기, 토론, 후기): \"헬리오시티 살기 어때?\", \"은마 주차 어때? 주민들은 뭐라고 해?\", 층간소음, 관리, 학군, 단점. Posts of 네이버페이 부동산 with date, title, text, topic, likes and replies, and whether Naver checked that the writer lives there. about: words to look for.",
  search: "Search 네이버페이 부동산: complexes (complexNumber, complexName, type, legalDivisionName/Number, coordinates), or legalDivisions, subwayStations, elementarySchool, redevelopmentAreas (every 재개발 구역 of a 구, 동 or name with redevelopmentAreaNumber, businessStep 사업단계 and 세대수, in one call: up to 40 s for a whole 구), presales. {hasNextPage, totalCount, list}.",
  complex: "One complex: sizes (each size people say, such as 전용 84㎡, with its pyeong numbers), summary (complexInfo: name, type, buildingCount, totalHouseholdNumber, address, 사용승인일...; 매물 price and count summary), pyeongs (number, name, supplyArea/exclusiveArea ㎡, roomCount, householdCount; name is the supply area) and buildings (동).",
  listing_stats: "매물 counts of now (Naver keeps none of the past: asil_listing_change has them) (dealCount, leaseDepositCount, leaseMonthlyCount, leaseShortTerm) and price ranges (원) of a complex. 월세 (rentMonthly..., rentShort...): Min is the 보증금 (LeaseMinPrice) and 월세 (MinPrice) of the cheapest 매물, Max of the dearest, so the 월세 of Min can be the higher one.",
  listings: "매물 of a complex, newest ranking first: {total, has_next, cursor, rows}. Each row has representativeArticleInfo (articleNumber, dongName, tradeType, priceInfo 원, floorInfo, spaceInfo ㎡, articleFeatureDescription, verificationInfo, brokerInfo) and the same 매물 from other 중개사, which make it long: brief: true for a list to read or compare. 중개보수 (brokerage fee) and 취득세 (tax) of one: naverland_article, not from memory. Pass cursor for the next page.",
  article: "One 매물 in full from its page: in_words (size, move_in 입주 시기, direction, heating, checked, loan 융자금, premium of a 분양권, key_money 권리금 of a shop, building from the 건축물대장 of a 단독, 상가 or 건물, illegal_building), where (지번, complex number or pnu), priceInfo (원, loan), detailInfo (articleDetailInfo: description, floor, direction, moveIn, verification; facilityInfo; spaceInfo; brokerInfo), plus maintenance_fee, agent_fee (중개보수) and, for a sale, tax (취득세 등). Several 매물: costs: false.",
  trades: "실거래가 of one size (84: all of 전용 84㎡, newest first) or one 평형: list of {tradeDate, floor, dealPrice / deposit·monthlyRent (원), tradeCategory 중개/직거래, isDelete 취소, isRenew 갱신 (전월세), alreadyDeposit·alreadyMonthlyRent the ones before}. isRenew false is 신규 or not reported: datagokr_apt_rents (contractType) tells them apart. The last year unless from is given. 역대 최고가 (record high): from: \"2006-01-01\", where: {\"order_by\": \"dealPrice desc 5\"}, and leave out rows with isDelete true.",
  prices: "시세 추이 of one 평형 from 한국부동산원 (kab), KB (kbstar) and 부동산뱅크 (neonet): weekly 매매·전세 시세 per source (원). by_date: true for rows (a file, a chart); each: \"year\" or \"month\" for many years in short; any length in one call.",
  home: "One home by 동 and 호 (\"은마 1동 1001호 공시가격\", \"우리 집 보유세\"): its 공시가격 of this year and last, and the 재산세 and 종합부동산세 of it; for a 빌라 also an estimate of its price. For whether a 전세 can be insured (HUG goes by the 공시가격), start here.",
  ranking: "The ten 아파트 complexes of a 구, 시, 시·도 or all of Korea whose last trade is furthest above or below the one before it, or with the most trades, in 1 to 12 months: \"강남구에서 최근 3개월 많이 오른 아파트\", \"서울 거래량 많은 단지\" in one call.",
  region_trend: "How the 아파트 of a 동, 구, 시 or all of Korea went, week by week or month by month, up to 10 years: the average asking price per 평 (매매, 전세) and the number of 매매.",
  tax: "공시가격 (official price) of the homes of one size of a complex, the lowest and the highest, and the 보유세 (재산세, 종합부동산세) Naver works out from them, a year (원).",
  around: "What is around a complex or 빌라, in one call: the assigned 초등학교 with its walk and class size, subway stations with their walk, buses, planned rail lines and stations (예정, 공사중) and the 재개발, 택지, 지구단위 areas it lies in.",
  villa: "A 빌라, 연립 or 다세대 building: households, 사용승인일, its sizes, and every 매매, 전세 and 월세 reported there with date, 전용면적, floor and contract term. With nearby: \"매매\" (전세, 월세) the newest trades of 빌라 of its size and age around it: \"이 빌라 가격 적당해?\", \"주변 빌라 실거래\".",
  maintenance: "관리비 (maintenance fee) of a complex for a home of one size: the latest month, the average, summer and winter averages and each month (원). What one 매물 costs is in naverland_article.",
  loan_limit: "How much of a home's price can be borrowed to buy it (주택담보대출 한도, LTV) in a 구 or 동, and whether it is a 투기과열지구, 수도권 or neither, for a buyer with no home, a first-time buyer (생애최초) and an owner of one: \"수지에서 8억 아파트 사면 대출 얼마\" is {near: \"용인시 수지구\", price: 800000000}.",
  price_now: "Latest 시세 of one 평형 per source (kab, kbstar, neonet): baseDate, dealPriceRange (ceiling/floor), dealAveragePrice, depositPriceRange, leaseAveragePrice, leasePerDealRate (원).",
  area_listings: "매물 near a place or in a map box, with conditions (any 매물 종류: 아파트, 오피스텔, 빌라, 원룸, 상가, 토지, 분양권 with its 프리미엄...; 매매, 전세, 월세 or 단기임대). \"강남역 근처 오피스텔 월세 1천에 100 이하\" is one call: near: \"강남역\", kinds: [\"오피스텔\"], trade: [\"월세\"], deposit_max: 10000000, rent_max: 1000000, sort: \"PRICE_ASC\", lines: true. What only the 중개사's text says (반려동물, 연세, 테라스): says. What a tenant pays and the 수익률 of a 상가, 오피스텔 or 건물 for sale, or the 전세 in a 세 안고 매물: with_lease: true. Nobody named a 동 or station: \"서울 역세권 오피스텔 월세 60 이하\" is one call too: near: \"서울\", walk_max: 10. Do not go through stations or complexes one by one. Answers {total, has_next, cursor, rows} with the same row shape as naverland_listings (brief: true for a list to read). Pass cursor for the next page.",
  redevelopment_areas: "The 재개발 and 재건축 구역 of a 동, 구, 시, or of 서울 or a 광역시 whole, each with its 사업단계, 세대수 and cheapest 매매, and how many are at each stage: \"부산에서 관리처분 난 재개발 구역\" is one call: {near: \"부산\", step: [\"관리처분인가\"]}. A whole city takes 10 to 40 seconds.",
  redevelopment: "A 재개발 구역: info (name, address, totalHouseholdNumber, businessStep, 건폐율·용적률), listing_stats and the first page of its 매물. 매물 of all 구역 of a place at a 사업단계: naverland_area_listings with step. A whole 구 of Seoul with every project and its stage is one call to the city's list: read_url({url: https://cleanup.seoul.go.kr/cleanup/bsnssttus/lscrMainIndx.do?scupBsnsSttus.signguCode=11710&pageSize=300, table: 진행단계}) (11710 송파구: the first five digits of its 법정동코드).",
  realtors: "중개사 with 매물 in a complex: realtorName, representativeName, address, phone, and articleCount, the 매물 the office has in all complexes together (not in this one).",
};

export const naverland: ConnectorModule = {
  tools: Object.fromEntries(Object.keys(handlers).map((k) => [k, {
    description: `${DESCRIPTIONS[k]!} Sent from the user's fin.land.naver.com tab in Chrome (their Naver sign-in).`,
    input: INPUTS[k]!, effect: "read" as const, handler: handlers[k]!,
  }])),
};
