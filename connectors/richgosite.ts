// richgosite: what 리치고 (m.richgo.ai) shows on its site and its official MCP server does not give: court auctions down to
// a 동 and to the last one, falls from the peak, how many asking prices were raised or cut, the best buildings of a complex,
// planned works around it, who lives there, and the board that ranks regions and complexes. What the site sells or covers (forecasts for 2 and 4 years, 권리분석, the sum of the income) is not read.
import { dayOfMonth } from "../src/connectors/dated.js";
import { validateInput } from "../src/connectors/input.js";
import type { ConnectorContext, ConnectorModule } from "../src/connectors/api.js";
import { veryNameFirst } from "../src/connectors/korean-names.js";
import type { InputField } from "../src/connectors/schema.js";
import type { Envelope } from "../src/core/types.js";
import { isRecord } from "../src/core/util.js";
import { fullMonths } from "./datagokr-moves.js";
import { formerlySaid, REGIONS, regionsNamed } from "./datagokr-regions.js";
import { isNamed, maybeMeant, properName, readAs, unexplained } from "./hogangnono.js";
import { type Deal, dealsOf } from "./ministry-deals.js";
import { areaNamed, isArea } from "./valuemap.js";

type Row = Record<string, unknown>;
type Args = Record<string, unknown>;
const ID = "richgosite", SITE = "https://m.richgo.ai";
const bad = (error: string, next?: string[]): Envelope => ({ ok: false, cause: "bad_request", error, ...(next ? { next_steps: next } : {}) }) as Envelope;
const num = (x: unknown): number | null => (typeof x === "number" && Number.isFinite(x) ? x : null);
const rows = (v: unknown): Row[] => (Array.isArray(v) ? v.filter(isRecord) : []);
const body = (env: Envelope): Row => { const d = isRecord(env.data) ? env.data : {}; return isRecord(d.result) ? d.result : "statusCode" in d ? {} : d; };
const kst = (ctx: ConnectorContext): string => new Date(ctx.now() + 9 * 3_600_000).toISOString().slice(0, 10);
const day = (x: unknown): string | null => { const s = String(x ?? "").slice(0, 10); return /^\d{4}-\d\d-\d\d$/.test(s) ? s : null; };
const median = (l: number[]): number | null => { const s = [...l].sort((a, b) => a - b), m = s.length >> 1; return s.length === 0 ? null : s.length % 2 === 1 ? s[m]! : (s[m - 1]! + s[m]!) / 2; };
const tenth = (n: number | null): number | null => (n === null ? null : Math.round(n * 10) / 10);
/** The site files 강원 and 전북 under the codes they had before 2023 and 2024; every other district is under today's. */
export const siteCode = (code: string): string => code.replace(/^51/, "42").replace(/^52/, "45");

interface Place { name: string; codes: string[]; ri?: string[] }
const isPlace = (x: Place | Envelope): x is Place => Array.isArray((x as Place).codes);
/** One 시, 군 or 구, all those of a city or province, or a 동, 읍, 면 or 리: ten digits each, as the site has them. */
async function placeOf(ctx: ConnectorContext, said: string, whole: boolean): Promise<Place | Envelope> {
  const text = said.trim().replace(/\s+/g, " "), old = formerlySaid(text); if (old !== undefined) return bad(old.error, old.now.map((n) => `region: "${n}"`));
  const found = regionsNamed(text), provinces = new Set(found.map((r) => r.province));
  if (found.length === 1 || (whole && found.length > 1 && provinces.size === 1)) return { name: found.length === 1 ? `${found[0]!.province} ${found[0]!.name}` : text, codes: found.map((r) => siteCode(`${r.code}00000`)) };
  if (found.length > 1) return bad(`"${text}" stands for ${found.length} districts, and this reads one${whole ? " province or city" : ""}.`, found.slice(0, 8).map((r) => `region: "${r.province} ${r.name}"`));
  const area = await areaNamed(ctx, text); if (!isArea(area)) return area;
  // The site knows a 읍 or 면 and none of its 리: those are read with their 읍 and picked by the address.
  const ri = area.parts.some((p) => !p.code.endsWith("00")) && /리$/.test(text) ? [...new Set(area.parts.map((p) => p.name.split(" ").at(-1)!))] : undefined;
  return { name: area.name, codes: [...new Set(area.parts.map((p) => siteCode(`${p.code.slice(0, 8)}00`)))], ...(ri !== undefined ? { ri } : {}) };
}

interface Complex { id: string; name: string; address: string }
interface Found { of: Complex; others: Complex[]; /** Set when the name said was not the site's own. */ as?: string }
const isFound = (x: Found | Envelope): x is Found => Array.isArray((x as Found).others);
async function complexNamed(ctx: ConnectorContext, said: string): Promise<Found | Envelope> {
  if (/^a[0-9A-Za-z]{6}$/.test(said)) return { of: { id: said, name: said, address: "" }, others: [] };
  const look = async (s: string): Promise<Complex[] | Envelope> => { const env = await ctx.get(ID, "/api/data/search", { params: { s, danji: "true", danjiAddr: "true" } }); return env.ok ? rows(body(env).apartList).map((r) => ({ id: String(r.danjiId ?? ""), name: String(r.danji ?? "").trim(), address: String(r.bjdAddress ?? "").trim() })).filter((r) => r.id !== "") : env; };
  let list = await look(said); if (!Array.isArray(list)) return list;
  let named = veryNameFirst(list.filter((r) => isNamed(r.name, said)), said, (r) => r.name), as: string | undefined;
  const fits = named.filter((r) => unexplained(said, r) === undefined), first = named[0]; if (fits.length > 0) named = fits;
  else if (first !== undefined) as = `"${said}" was read as ${first.name} (${first.address}), but "${unexplained(said, first)!}" is not in its name or address: it is most likely ANOTHER complex, so give the name with its 동 or as naverland_search has it`;
  if (named.length > 0) as ??= await maybeMeant(ctx, said, named);
  else {
    const known = await properName(ctx, said), again = known === undefined ? [] : await look(known.name);
    if (known !== undefined && Array.isArray(again)) { named = veryNameFirst(again.filter((r) => isNamed(r.name, known.name) && r.address.includes(known.dong)), known.name, (r) => r.name); if (again.length > 0) list = again; if (named[0] !== undefined) as = readAs(said, named[0].name); }
  }
  if (named.length === 0) return bad(`리치고 finds no complex "${said}"${list.length > 0 ? `; what it offers instead: ${list.slice(0, 5).map((r) => `${r.name} (${r.address})`).join(", ")}` : ""}. Try a part of the name with its 동; naverland_search knows other spellings.`);
  return { of: named[0]!, others: named.slice(1, 6), ...(as !== undefined ? { as } : {}) };
}
const alsoNamed = (f: Found): string[] => [...(f.as !== undefined ? [f.as] : []), ...(f.others.length === 0 ? [] : [`other complexes by that name: ${f.others.map((o) => `${o.name} (${o.address}, id ${o.id})`).join("; ")}`])];
const COMPLEX: InputField = { type: "string", required: true, description: "The complex by name, best with its 동 (\"잠실동 리센츠\"), or its id at 리치고 as another answer gave it" };

/** Every kind the site's own form offers (read from its code on 2026-12-31), but for cars and mining or fishing rights. Fifteen were known before, and shops filed as 업무시설 or 판매시설 were not found. */
const KINDS = ["아파트", "주상복합아파트", "다세대", "연립", "단독주택", "다가구주택", "근린주택", "다중주택", "기숙사고시원", "오피스텔", "오피스텔주거용", "근린시설", "상가", "아파트상가", "주상복합상가", "판매시설", "업무시설", "숙박", "창고", "기타건물", "동물식물시설", "교육연구시설", "의료시설", "자동차시설", "노유자시설", "주유소위험물시설", "운동시설", "위락시설", "문화집회시설", "종교시설", "분뇨쓰레기처리시설", "관광휴게시설", "수련시설", "묘지관리시설", "목욕시설",
  "공장", "아파트형공장", "제조업소", "대지", "전", "답", "전답", "임야", "과수원", "잡종지", "도로", "공장용지", "창고용지", "목장용지", "기타토지", "묘지", "주차장용지", "주유소용지", "하천", "구거", "유지", "양어장용지", "종교용지", "유원지", "염전", "공원", "체육용지", "제방", "철도용지", "수도용지", "학교용지", "광천지", "사적지"] as const;
const SHOPS = ["근린시설", "상가", "아파트상가", "주상복합상가", "판매시설"], FARMS = ["전", "답", "전답", "과수원"], LAND = KINDS.slice(KINDS.indexOf("대지"));
/** What people say, as the kinds the courts' papers have; a word that is a kind itself can stand for more than that one. */
const SAID: Readonly<Record<string, readonly string[]>> = { 아파트: ["아파트", "주상복합아파트"], 주상복합: ["주상복합아파트", "주상복합상가"], 오피스텔: ["오피스텔", "오피스텔주거용"], 빌라: ["다세대", "연립"], 상가: SHOPS, 근린상가: SHOPS, 점포: SHOPS, 사무실: ["업무시설"], 오피스: ["업무시설"], 단독: ["단독주택"], 다가구: ["다가구주택"], 원룸: ["다가구주택", "다중주택"], 원룸건물: ["다가구주택", "다중주택"], 고시원: ["기숙사고시원"], 주택: ["단독주택", "다가구주택", "근린주택", "다중주택"], 상가주택: ["근린주택"], 모텔: ["숙박"], 호텔: ["숙박"], 펜션: ["숙박"], 숙박시설: ["숙박"], 주유소: ["주유소위험물시설", "주유소용지"], 지식산업센터: ["아파트형공장"], 토지: LAND, 땅: LAND, 농지: FARMS, 밭: ["전", "전답"], 논: ["답", "전답"], 산: ["임야"] };
/** The marks a case can carry (its remarks), as counted in 2,327 open cases of five regions on 2026-12-31. */
const MARKS = ["대항력있는임차인", "선순위임차권", "선순위전세권", "HUG인수조건변경", "지분매각", "유치권에의한경매", "법정지상권", "분묘기지권", "건물만매각", "대지권미등기", "토지별도등기", "별도등기", "위반건축물", "맹지", "개발행위허가제한구역", "농지취득자격증명", "토지거래허가구역", "재매각", "중복사건", "병합사건"] as const;
const TENANT = ["대항력있는임차인", "선순위임차권", "선순위전세권"], RISKS = [...TENANT, "지분매각", "유치권에의한경매", "법정지상권", "분묘기지권", "건물만매각", "대지권미등기", "토지별도등기", "별도등기", "위반건축물", "맹지"];
const MARKS_SAID: Readonly<Record<string, readonly string[]>> = { 위험: RISKS, 권리위험: RISKS, 특수물건: RISKS, risks: RISKS, 임차인: TENANT, 대항력: TENANT, 세입자: TENANT, 별도등기: ["토지별도등기", "별도등기"], HUG: ["HUG인수조건변경"], 농취증: ["농지취득자격증명"], 토허제: ["토지거래허가구역"] };
/** The marks meant by what is said, or undefined where one is not known. */
const marksOf = (said: readonly unknown[]): string[] | undefined => { const out: string[] = []; for (const w of said) { const t = String(w).replace(/\s/g, ""), of = MARKS_SAID[t] ?? MARKS.filter((m) => m === t || (t.length > 1 && m.includes(t))); if (of.length === 0) return undefined; out.push(...of); } return [...new Set(out)]; };
// A sale stands under 매각 until it is paid for, and then under 종료 with the cases that were withdrawn (those have no price).
const STATES = { open: ["진행중"], postponed: ["연기"], sold: ["매각", "종료"] } as const;
const SORTS = { soonest: "입찰일빠른순", failures: "유찰횟수높은순", newest: "등록일최근순", latest_sale: "낙찰일최근순" } as const;
/** Orders the site has none of: every case that fits is read, then put in order here. */
const OWN_SORTS = ["cheapest", "dearest", "lowest_percent", "highest_percent", "largest", "below_sales"] as const;
/** The lists of the ministry a case is held against, and the months read: 빌라 and 오피스텔 of one lot and size are seldom sold (in 부평 and 화곡동 43 of 162 cases had a sale in 12 months, 16 in 6). */
const SALE_LISTS = { sale: 6, villaSale: 12, officetelSale: 12 } as const;
type SaleList = keyof typeof SALE_LISTS;
const saleListOf = (r: Row): SaleList | undefined => { const t = String(r.itemType ?? ""); return /오피스텔/.test(t) ? "officetelSale" : /다세대|연립|빌라/.test(t) ? "villaSale" : /아파트/.test(t) || isRecord(r.danjiInfo) ? "sale" : undefined; };
/** Months of one list of one district read in one call: more where the order asked for needs them. */
const MONTHS_READ = 110, MONTHS_BESIDE = 60;
interface Sold { sales: number; sales_median: number | null; last_sale: string | null; lowest_bid_percent_of_sales: number | null }
/** 아파트, 빌라 and 오피스텔 of the list with what the same size on the same lot was sold for: the lot number (pnu) ties them, not the name, which each side writes in its own way. */
async function salesBeside(ctx: ConnectorContext, list: readonly Row[], most: number): Promise<{ of: Map<string, Sold>; missed: string | undefined }> {
  const of = new Map<string, Sold>(), here = list.filter((r) => saleListOf(r) !== undefined), info = (r: Row): Row => (isRecord(r.bjdInfo) ? r.bjdInfo : {});
  const code = (r: Row): string => String(info(r).bjdCode ?? "").slice(0, 5).replace(/^42/, "51").replace(/^45/, "52"), key = (r: Row): string => `${saleListOf(r)!} ${code(r)}`, keys = [...new Set(here.filter((r) => code(r).length === 5).map(key))];
  if (keys.length === 0) return { of, missed: undefined };
  const lists = (l: string[]): number => l.reduce((n, k) => n + SALE_LISTS[k.split(" ")[0] as SaleList], 0), cost = lists(keys);
  // 부산 asked for 아파트 has a few filed as 오피스텔 in every 구: the kind with the most cases is read first, and what does not fit is said.
  let unread = "";
  if (cost > most && most === MONTHS_READ) {
    const kinds = (Object.keys(SALE_LISTS) as SaleList[]).map((l) => ({ l, n: here.filter((r) => saleListOf(r) === l).length, keys: keys.filter((k) => k.startsWith(`${l} `)) })).sort((x, y) => y.n - x.n), read: string[] = [];
    for (const k of kinds) if (k.keys.length > 0) { if (lists([...read, ...k.keys]) <= most) read.push(...k.keys); else unread += `${unread === "" ? "" : ", "}${k.n} filed as ${{ sale: "아파트", villaSale: "빌라", officetelSale: "오피스텔" }[k.l]}`; }
    if (read.length > 0) keys.splice(0, keys.length, ...read);
  }
  if (lists(keys) > most) return { of, missed: `what such homes were sold for was not read (${new Set(here.map(code)).size} districts, too many lists): one 구 or 시, or only one of 아파트, 빌라 and 오피스텔, has it beside each case${most < MONTHS_READ && cost <= MONTHS_READ ? ", or sort: below_sales here" : ""}` };
  const deals = new Map<string, Deal[] | undefined>(); for (const k of keys) { const [l, c] = k.split(" ") as [SaleList, string]; deals.set(k, await dealsOf(ctx, l, c, fullMonths(ctx.now(), SALE_LISTS[l]))); }
  if ([...deals.values()].every((d) => d === undefined)) return { of, missed: "the ministry's sales could not be read (no data.go.kr key, or no answer): kbland_types has the KB시세 of a complex" };
  for (const r of here) {
    const pnu = String(r.pnu ?? ""), m2 = num(r.buildingTotalArea), known = deals.get(key(r)); if (known === undefined || pnu.length !== 19 || m2 === null) continue;
    const main = String(Number(pnu.slice(11, 15))), sub = Number(pnu.slice(15)), lot = sub > 0 ? `${main}-${sub}` : main, name = isRecord(r.danjiInfo) ? String(r.danjiInfo.name ?? "") : "", dong = String(info(r).emd ?? "");
    const near = known.filter((d) => d.direct !== true && (d.dong === dong || d.dong.startsWith(`${dong} `))), own = near.filter((d) => d.jibun === lot), same = (own.length > 0 ? own : near.filter((d) => name !== "" && (d.jibun ?? "").split("-")[0] === main && (isNamed(d.name, name) || isNamed(name, d.name)))).filter((d) => Math.abs(d.m2 - m2) < 1.5).sort((x, y) => y.date.localeCompare(x.date));
    const mid = median(same.map((d) => d.won * 10_000)), low = num(r.lowestSellingPrice), part = /지분매각|건물만매각/.test(String(r.keyword ?? ""));
    of.set(String(r.id), { sales: same.length, sales_median: mid, last_sale: same[0] === undefined ? null : `${same[0].date} ${same[0].won.toLocaleString("en-US")}만원 ${same[0].floor}층`, lowest_bid_percent_of_sales: mid === null || low === null || part ? null : tenth((low / mid) * 100) });
  }
  return { of, missed: unread === "" ? undefined : `the sales for ${unread} were not read (${new Set(here.map(code)).size} districts, too many lists), and those stand last: one 구 has them` };
}
const PART = 100, MOST_PARTS = 8;
const AUCTIONS: Record<string, InputField> = {
  region: { type: "string", required: true, description: "A 동, 읍, 면 or 리 with its 구, 시 or 군 (\"김포시 구래동\"), a 구, 시 or 군, or a whole 시·도 (\"서울\")" },
  kinds: { type: "array", items: { type: "string" }, description: "Only these kinds: 아파트, 오피스텔, 빌라, 주택, 다가구, 상가, 사무실, 숙박, 공장, 창고, 지식산업센터, 토지, 농지, 임야, or one of the 68 the courts' papers have (주상복합상가, 업무시설, 잡종지 ...). Left out: every kind" },
  state: { type: "string", default: "open", enum: Object.keys(STATES), words: { 진행중: "open", 진행: "open", 연기: "postponed", 매각: "sold", 낙찰: "sold" }, description: "open: bids still to come; postponed; sold: what past ones went for (낙찰가)" },
  price_max: { type: "integer", description: "The lowest bid now asked (최저가), at most, in 원" },
  price_min: { type: "integer", description: "The lowest bid now asked, at least, in 원" },
  failures_min: { type: "integer", description: "Failed at least this many times (유찰)" },
  until: { type: "string", description: "open ones with a bidding day no later than this, YYYY-MM-DD" },
  from: { type: "string", description: "sold ones: since this day, YYYY-MM-DD. Left out: the last 12 months" },
  without: { type: "array", items: { type: "string" }, description: `Leave out cases that carry one of these marks: 위험 (all that can cost a buyer more: ${RISKS.join(", ")}), or single ones (지분매각, 대항력, 유치권, 맹지, 재매각, 토지거래허가구역 ...)` },
  marks: { type: "array", items: { type: "string" }, description: "Only cases that carry one of these marks: [\"HUG인수조건변경\"], [\"유치권\"], [\"지분매각\"]" },
  building_m2_min: { type: "number", description: "At least this large, 건물 ㎡ (one 평 is 3.3): a factory of its own and not a unit in a building: 300" },
  building_m2_max: { type: "number", description: "At most this large, 건물 ㎡" },
  land_m2_min: { type: "number", description: "At least this much land, 토지 ㎡" },
  sort: { type: "string", enum: [...Object.keys(SORTS), ...OWN_SORTS], words: { 유찰많은순: "failures", 입찰일빠른순: "soonest", 최신순: "newest", 싼순: "cheapest", 가격낮은순: "cheapest", 비싼순: "dearest", 가격높은순: "dearest", 감정가대비싼순: "lowest_percent", 낙찰가율높은순: "highest_percent", 낙찰가율낮은순: "lowest_percent", 넓은순: "largest", 시세대비싼순: "below_sales", 시세보다싼순: "below_sales" }, description: "soonest bidding day (the default), most failures, newest filed, cheapest or dearest (the lowest bid; for sold ones the price), lowest_percent or highest_percent of the 감정가, largest building (or land), below_sales (open 아파트, 빌라, 오피스텔: the lowest bid against what the same size there was sold for, 시세 대비 싼 순); for sold ones latest_sale is the default" },
  size: { type: "integer", default: 50, max: 800, description: "How many" },
};
async function auctions(given: Args, ctx: ConnectorContext): Promise<Envelope> {
  const v = validateInput(AUCTIONS, given); if (!v.ok) return bad(v.errors.join("; "));
  const a = v.value as { region: string; kinds?: unknown[]; state: keyof typeof STATES; price_max?: number; price_min?: number; failures_min?: number; until?: string; from?: string; sort?: keyof typeof SORTS | (typeof OWN_SORTS)[number]; without?: unknown[]; marks?: unknown[]; building_m2_min?: number; building_m2_max?: number; land_m2_min?: number; size: number };
  const kinds: string[] = [];
  for (const k of a.kinds ?? []) { const s = String(k).replace(/\s/g, ""), of = SAID[s] ?? (KINDS as readonly string[]).filter((x) => x === s); if (of.length === 0) return bad(`리치고 has no kind "${String(k)}" of auction. The kinds: ${KINDS.join(", ")}.`); kinds.push(...of); }
  const without = marksOf(a.without ?? []), marked = marksOf(a.marks ?? []); if (without === undefined || marked === undefined) return bad(`the marks of a case are ${MARKS.join(", ")}; 위험 stands for those that can cost a buyer more.`);
  a.until = dayOfMonth(a.until, true, true); a.from = dayOfMonth(a.from, false);
  if (a.until !== undefined && day(a.until) !== a.until) return bad(`until is YYYY-MM-DD; "${a.until}" is none.`);
  if (a.from !== undefined && day(a.from) !== a.from) return bad(`from is YYYY-MM-DD; "${a.from}" is none.`);
  const at = await placeOf(ctx, a.region, true); if (!isPlace(at)) return at;
  // Without a first day the site lists cases of a year ago as still open.
  const sold = a.state === "sold", since = a.from ?? kst(ctx).replace(/^\d{4}/, (y) => String(Number(y) - 1)).replace(/02-29$/, "02-28"), own = (OWN_SORTS as readonly string[]).includes(a.sort ?? ""), sized = a.building_m2_min !== undefined || a.building_m2_max !== undefined || a.land_m2_min !== undefined, whole = sold || at.ri !== undefined || own || sized || without.length > 0 || marked.length > 0, wanted = whole ? Infinity : a.size;
  const filter = {
    ...(kinds.length > 0 ? { itemTypeDetails: [...new Set(kinds)] } : {}),
    ...(a.state === "open" ? { biddingDateRange: { min: `${kst(ctx)}T00:00:00Z`, max: `${a.until ?? "9999-12-31"}T00:00:00Z` } } : {}),
    ...(a.price_max !== undefined || a.price_min !== undefined ? { lowestPriceRange: { min: a.price_min ?? 0, max: a.price_max ?? 9_999_999_999_999 } } : {}),
    ...(a.failures_min !== undefined ? { numberOfFailuresRange: { min: a.failures_min, max: 999 } } : {}),
  };
  const all: Row[] = [], had = new Set<string>(), voided = new Set<string>(), most = whole ? 14 : MOST_PARTS, asSite = own || sold ? undefined : SORTS[a.sort as keyof typeof SORTS]; let env: Envelope = bad("nothing was asked"), total = 0, cut = false;
  for (const status of STATES[a.state]) for (let part = 0, asked = 0; part < most; part++) {
    env = await ctx.get(ID, "/api/data/auction/search", { method: "POST", body: { offset: asked, limit: Math.min(PART, wanted - asked), bjdCodes: at.codes, filter: { statusTypes: [status], ...filter }, orderType: sold ? SORTS.latest_sale : asSite ?? SORTS.soonest } }); if (!env.ok) return env;
    const b = body(env), got = rows(b.items), of = num(b.totalCount) ?? 0, kept = got.filter((r) => !had.has(String(r.id)) && (!sold || ((num(r.sellingPrice) ?? 0) > 0 && (day(r.sellingDate) ?? "") >= since)));
    // A sale that came to nothing has the price 0: 노원구 had two in a year, which made its 낙찰가율 95.1 instead of 97.1.
    if (sold) for (const r of got) if (num(r.sellingPrice) === 0 && (day(r.sellingDate) ?? "") >= since) voided.add(String(r.id));
    for (const r of kept) had.add(String(r.id)); all.push(...kept); asked += got.length; total = of;
    // Sales come newest first, with cases among them that fell through and have a day and no price: only an older day is the end.
    if (got.length === 0 || asked >= of || asked >= wanted || (sold && (day(got.at(-1)!.sellingDate) ?? "") < since)) break;
    if (part === most - 1) cut = whole;
  }
  if (sold) { total = all.length; all.sort((x, y) => String(y.sellingDate).localeCompare(String(x.sellingDate))); }
  if (sized) { const m2 = (r: Row, k: string): number => num(r[k]) ?? 0; const fit = all.filter((r) => m2(r, "buildingTotalArea") >= (a.building_m2_min ?? 0) && (a.building_m2_max === undefined || (m2(r, "buildingTotalArea") > 0 && m2(r, "buildingTotalArea") <= a.building_m2_max)) && m2(r, "groundTotalArea") >= (a.land_m2_min ?? 0)); total = fit.length; all.splice(0, all.length, ...fit); }
  if (at.ri !== undefined) { const here = all.filter((r) => String(r.address ?? "").split(/[\s,()]+/).some((w) => at.ri!.includes(w))); total = here.length; all.splice(0, all.length, ...here); }
  let left = 0, hug = 0;
  if (without.length > 0 || marked.length > 0) {
    const of = (r: Row): string[] => String(r.keyword ?? "").split(",").map((w) => w.replace(/\s/g, "")), fit = all.filter((r) => { const m = of(r); if (marked.length > 0 && !m.some((w) => marked.includes(w))) return false; if (!m.some((w) => without.includes(w))) return true; left++; if (m.includes("HUG인수조건변경")) hug++; return false; });
    total = fit.length; all.splice(0, all.length, ...fit);
  }
  let against = a.state === "open" && a.sort === "below_sales" ? await salesBeside(ctx, all, MONTHS_READ) : undefined;
  if (a.sort === "below_sales") { if (against === undefined) return bad("below_sales is for open cases."); if (against.of.size === 0) return bad(against.missed ?? `no 아파트, 빌라 or 오피스텔 with bids to come in ${at.name} to set against sales.`); }
  if (own || (sold && a.sort === "failures")) {
    const price = (r: Row): number | null => num(sold ? r.sellingPrice : r.lowestSellingPrice) || null, percent = (r: Row): number | null => { const of = num(r.appraisedPrice), p = price(r); return p === null || !of ? null : p / of; };
    const of = { cheapest: price, dearest: price, lowest_percent: percent, highest_percent: percent, failures: (r: Row) => num(r.numberOfFailures), below_sales: (r: Row) => against?.of.get(String(r.id))?.lowest_bid_percent_of_sales ?? null, largest: (r: Row) => num(r.buildingTotalArea) || num(r.groundTotalArea) }[a.sort as string]!, up = a.sort === "below_sales" || a.sort === "cheapest" || a.sort === "lowest_percent";
    all.sort((x, y) => { const m = of(x), n = of(y); return m === null ? (n === null ? 0 : 1) : n === null ? -1 : up ? m - n : n - m; });
  }
  if (a.state === "open") against ??= await salesBeside(ctx, all.slice(0, a.size), MONTHS_BESIDE);
  const sum = (k: string): number => all.reduce((n, r) => n + (num(r[k]) ?? 0), 0), rate = sold && sum("appraisedPrice") > 0 ? tenth((sum("sellingPrice") / sum("appraisedPrice")) * 100) : null;
  // 평택 on 2026-12-31: a whole block of flats, appraised at 204억, sold at 49% and took the rate of 302 sales from 76 to 71.
  const big = rate === null || all.length < 5 ? undefined : all.reduce((x, y) => ((num(y.appraisedPrice) ?? 0) > (num(x.appraisedPrice) ?? 0) ? y : x)), bigOf = num(big?.appraisedPrice) ?? 0, others = sum("appraisedPrice") - bigOf, rest = big !== undefined && others > 0 ? tenth(((sum("sellingPrice") - (num(big.sellingPrice) ?? 0)) / others) * 100) : null;
  const heavy = big !== undefined && rest !== null && rate !== null && bigOf > others * 0.05 && Math.abs(rest - rate) >= 2 ? `one case alone moves that rate: without ${String(big.address ?? "").replace(/\s+/g, " ").trim()} (감정가 ${Math.round(bigOf / 1e8)}억, sold for ${tenth(((num(big.sellingPrice) ?? 0) / bigOf) * 100) ?? "?"}%${(num(big.buildingTotalArea) ?? 0) > 1000 ? ", a whole building" : ""}) it is ${rest}%. Tell that one` : undefined;
  const share = (n: number | null, of: number | null): number | null => (n === null || of === null || of === 0 ? null : tenth((n / of) * 100));
  const list = all.slice(0, a.size).map((r) => {
    const appraised = num(r.appraisedPrice), lowest = num(r.lowestSellingPrice), won = num(r.sellingPrice), home = isRecord(r.danjiInfo) ? r.danjiInfo.name : undefined;
    return { ...(sold ? { sold_on: day(r.sellingDate) } : { bidding: day(r.biddingDate) }), address: String(r.address ?? "").replace(/\s+/g, " ").trim(), kind: r.itemType, ...(typeof home === "string" ? { complex: home } : {}), appraised, lowest_bid: lowest, ...(sold ? { sold_for: won, percent_of_appraised: share(won, appraised), bidders: num(r.bidders) } : { percent_of_appraised: share(lowest, appraised), ...(against !== undefined && against.of.size > 0 ? against.of.get(String(r.id)) ?? { sales: null, sales_median: null, last_sale: null, lowest_bid_percent_of_sales: null } : {}) }),
      failures: num(r.numberOfFailures), building_m2: num(r.buildingTotalArea), land_m2: num(r.groundTotalArea), case: `${String(r.caseSite ?? "")} ${String(r.caseName ?? "")}${num(r.itemNumber) !== null ? ` (${String(r.itemNumber)})` : ""}`.trim(), remarks: typeof r.keyword === "string" && r.keyword !== "" ? r.keyword : null, id: r.id };
  });
  // 유성구 on 2026-12-31: 8 of the 91 flats sold were labelled 오피스텔 or 상가, all of them small units of mixed buildings.
  const LABELS: Readonly<Record<string, RegExp>> = { 아파트: /아파트/, 오피스텔: /오피스텔/, 빌라: /빌라|다세대|연립/ }, asked = (a.kinds ?? []).map((k) => String(k).replace(/\s/g, "")), label = asked.length === 1 ? LABELS[asked[0]!] : undefined;
  const elsewise = label === undefined ? 0 : list.filter((r) => typeof r.kind === "string" && !label.test(r.kind)).length;
  const middle = tenth(median(list.flatMap((r) => (r.percent_of_appraised === null ? [] : [r.percent_of_appraised]))));
  return { ...env, params: { region: a.region, state: a.state }, data: { total, ...(rate !== null ? { sold_for_percent_of_appraised: rate } : {}), ...(middle !== null ? { median_percent_of_appraised: middle } : {}), rows: list }, note: [
    total === 0 ? `리치고 lists no such auction in ${at.name}` : `${sold ? "court auctions sold" : `court auctions ${a.state === "open" ? "with bids still to come" : "postponed"}`} in ${at.name}: ${list.length} of ${total}, prices in 원${sold ? `, since ${since}` : ""}${list.length < total ? `; the rest: size up to 800${total > 800 ? ", a smaller region or fewer kinds" : ""}` : ""}`,
    ...(left > 0 ? [`${left} with ${without.length > 4 ? "a mark that can cost a buyer more" : without.join(", ")} are left out${hug > 0 ? `, ${hug} of them with HUG인수조건변경 (the guarantee corporation gives up its claim on the buyer, as a rule less of a danger: marks: ["HUG인수조건변경"] shows them)` : ""}. No mark is no proof that a case is clean: the 매각물건명세서 decides`] : []),
    ...(elsewise > 0 ? [`${elsewise} of the ${list.length} rows carry another word in kind than the one asked for, and belong here: the search goes by the use of the building in the register, kind is the label of the case. As a rule they are units of 도시형생활주택 and 주상복합, smaller and sold for less: leave them out when only ordinary ${asked[0]} are wanted`] : []),
    ...(list.length === 0 ? [] : [...(rate !== null ? [`sold_for_percent_of_appraised is the 낙찰가율 as it is usually given: all ${total} prices together against their 감정가 together`] : []), ...(heavy !== undefined ? [heavy] : []), ...(kinds.includes("상가") && !kinds.includes("교육연구시설") ? ["units of a shopping building filed as 학원, 체육관, 병원 or 사무실 are under kinds: [\"교육연구시설\", \"운동시설\", \"의료시설\", \"노유자시설\", \"업무시설\"] and not here (19 beside 134 in 세종)"] : []), ...(against !== undefined && against.of.size > 0 ? ["sales_median and last_sale are the ministry's sales of the same size (전용면적) on the same lot (아파트: the last 6 months; 빌라 and 오피스텔: 12), without 직거래 and cancelled ones, sales how many; 0 is common for a 빌라 and no fault; lowest_bid_percent_of_sales is the bid against that median, null for a share. No other call is needed for them. A low floor sells for less, the winning bid is as a rule well above the lowest one, and a lowest bid under half of the sales nearly always has a reason, told here or not"] : []), ...(own && without.length === 0 && list.slice(0, 5).some((r) => /대항력|임차권|전세권|지분|유치권/.test(String(r.remarks ?? ""))) ? ["cases at the top are cheap for what their remarks say (a tenant's deposit the buyer pays, a share): without: [\"위험\"] leaves those out"] : []), ...(against?.missed !== undefined ? [against.missed] : []), ...(voided.size > 0 ? [`${voided.size} more had a buyer and no price in the end (to be sold again, 재매각): not counted here`] : []), ...(cut ? [`리치고 has more than were read here (${PART * most} cases): total is not all of them. ${own ? "the order is of those read. " : ""}Take a smaller region${sold ? " or a later from" : ", fewer kinds or a price_max"}`] : []), `percent_of_appraised is ${sold ? "낙찰가율, the price against the 감정가" : "the lowest bid now against the 감정가"}; the median is of the ${list.length} given`, "remarks (대항력있는임차인, 유치권, 지분매각 ...) are what may cost a buyer more: the court's papers (https://www.courtauction.go.kr) decide, and dates are changed late", ...(a.state === "open" ? ["리치고 can lack a case (2 of the court's 14 in one 구 on 2026-12-31): do not say these are all"] : []), `one case with its pictures: ${SITE}/auctionMobile/<id>`]),
  ].join(". ") };
}

/** A 구, 시 or 군, or a 시 of up to six 구 (창원시) whole; more than that is too much for one answer. */
async function districtsOf(ctx: ConnectorContext, said: string): Promise<Place | Envelope> {
  const wide = await placeOf(ctx, said, true); return isPlace(wide) && wide.codes.length > 6 ? placeOf(ctx, said, false) : wide;
}

const FALLEN: Record<string, InputField> = {
  region: { type: "string", description: "One 구, 시 or 군 (\"성남시 분당구\", \"창원시\") or a 동 of it" },
  complex: { type: "string", description: "Instead of region: a complex by name, set against those within 1 km" },
  pyeong: { type: "integer", description: "With complex: the 평 (supply area) to look at. Left out: the one that fell most" },
  by: { type: "string", default: "percent", enum: ["percent", "amount"], words: { 하락률: "percent", 하락액: "amount" }, description: "The largest fall in percent, or in money" },
  households_min: { type: "integer", description: "Only complexes with at least this many homes" },
  size: { type: "integer", default: 40, max: 200, description: "How many" },
};
async function fallen(given: Args, ctx: ConnectorContext): Promise<Envelope> {
  const v = validateInput(FALLEN, given); if (!v.ok) return bad(v.errors.join("; "));
  const a = v.value as { region?: string; complex?: string; pyeong?: number; by: string; households_min?: number; size: number };
  if ((a.region === undefined) === (a.complex === undefined)) return bad("give region or complex, one of the two.", ['region: "서울 송파구"', 'complex: "잠실동 리센츠"']);
  const row = (r: Row): Row => ({ name: r.name, dong: r.emd, pyeong: num(r.pyeongType), "peak_만원": num(r.peakPrice), peak_date: day(r.peakDate), "last_만원": num(r.lastPrice), last_date: day(r.lastDate), last_floor: num(r.lastFloor), "fall_만원": num(r.dropAmount), percent: num(r.dropPct), as_cheap_as: day(r.backToDate), recent_trades: num(r.recentCount), households: num(r.households), ...(r.caution ? { caution: r.caution } : {}), id: r.danjiId });
  const envs: Envelope[] = []; let name = "", me: Row | undefined, more: string[] = [];
  if (a.complex !== undefined) {
    const got = await complexNamed(ctx, a.complex.trim()); if (!isFound(got)) return got;
    const env = await ctx.get(ID, `/v2/Danji/${got.of.id}/decline-race`, { params: { scope: "near", ...(a.pyeong !== undefined ? { pyeongType: String(a.pyeong) } : {}) } }); if (!env.ok) return env;
    envs.push(env); const b = body(env); me = isRecord(b.me) ? row(b.me) : undefined; name = String(b.scopeLabel ?? got.of.name); more = alsoNamed(got);
  } else {
    const at = await districtsOf(ctx, a.region!); if (!isPlace(at)) return at;
    name = at.name;
    for (const code of at.codes.slice(0, 6)) { const env = await ctx.get(ID, code.endsWith("00000") ? `/v2/DeclineRace/sgg/${code.slice(0, 5)}` : `/v2/DeclineRace/emd/${code.slice(0, 8)}00`, { params: { sort: a.by === "amount" ? "amount" : "pct" } }); if (!env.ok) return env; envs.push(env); }
  }
  const seen = new Set<string>(), all = envs.flatMap((e) => rows(body(e).items)).filter((r) => { const k = `${String(r.danjiId)}|${String(r.pyeongType)}`; return !seen.has(k) && seen.add(k); });
  const key = a.by === "amount" ? "fall_만원" : "percent", order = a.by === "amount" ? -1 : 1;
  const kept = all.filter((r) => a.households_min === undefined || (num(r.households) ?? 0) >= a.households_min).map(row).sort((x, y) => order * ((num(x[key]) ?? 0) - (num(y[key]) ?? 0)));
  const total = envs.reduce((n, e) => n + (num(body(e).total) ?? 0), 0);
  return { ...envs[0]!, params: { ...(a.region !== undefined ? { region: a.region } : { complex: a.complex }), by: a.by }, data: { total, ...(me !== undefined ? { complex: me } : {}), rows: kept.slice(0, a.size) }, note: [
    all.length === 0 && me === undefined ? `리치고 has no fall to show for ${name}` : `how far the last sale of each complex is below its peak, ${name}: the last sale of these 3 months against the dearest of the 2 years before (not of all time), without 직거래, cancelled ones and floors 1 and 2; of each complex the size that fell most; as_cheap_as is the day such a price was last paid`,
    ...(all.length > 0 && all.length < total ? [`리치고 gives the ${all.length} largest of ${total}`] : []), "it is one sale each: look at the trades (naverland_trades) before calling it the market", ...more,
  ].join(". ") };
}

const MOOD: Record<string, InputField> = { regions: { type: "array", items: { type: "string" }, required: true, description: "One to six 구, 시, 군, or whole 시·도: [\"서울\", \"송파구\", \"성남시 분당구\"]" } };
const PROVINCES: Readonly<Record<string, string>> = { 서울: "11", 부산: "26", 대구: "27", 인천: "28", 대전: "30", 울산: "31", 세종: "36", 경기: "41", 강원: "42", 충북: "43", 충남: "44", 전북: "45", 경북: "47", 경남: "48", 제주: "50" };
const PROVINCE_OF: Readonly<Record<string, string>> = { ...Object.fromEntries(Object.entries(PROVINCES).map(([k, v]) => [v, k])), "12": "전남광주" };
async function askingMoves(given: Args, ctx: ConnectorContext): Promise<Envelope> {
  const v = validateInput(MOOD, given); if (!v.ok) return bad(v.errors.join("; "));
  const said = (v.value.regions as unknown[]).map((x) => String(x).trim()); if (said.length === 0 || said.length > 6) return bad("regions takes one to six names.");
  const out: Row[] = [], none: string[] = []; let env: Envelope = bad("nothing was asked");
  for (const s of said) {
    const whole = PROVINCES[s.replace(/(?:특별자치|광역|특별)?[시도]$/, "")], at: Place | Envelope = whole !== undefined ? { name: s, codes: [`${whole}00000000`] } : await districtsOf(ctx, s); if (!isPlace(at)) return at;
    if (at.codes.some((c) => !c.endsWith("00000"))) return bad(`리치고 counts this for a 구, 시 or 군, not for a 동: "${s}".`);
    for (const [deal, word] of [["Meme", "매매"], ["Jeonse", "전세"]] as const) {
      const parts: Row[] = []; for (const code of at.codes) { env = await ctx.get(ID, `/api/data/signal/offer-price-trend/${code}/${deal}`); if (!env.ok) return env; const b = body(env); if (num(b.totalCount) !== null) parts.push(b); }
      if (parts.length < at.codes.length) { none.push(`${at.name} ${word}`); continue; }
      const n = (k: string): number => parts.reduce((sum, b) => sum + (num(b[k]) ?? 0), 0), one = n("upCount1Month") + n("downCount1Month") + n("steadyCount1Month"), pct = (k: string): number | null => (one === 0 ? null : tenth((n(k) / one) * 100));
      out.push({ region: at.name, deal: word, raised: n("upCount1Month"), cut: n("downCount1Month"), unchanged: n("steadyCount1Month"), raised_percent: pct("upCount1Month"), cut_percent: pct("downCount1Month"), raised_2_months: n("upCount2Month"), cut_2_months: n("downCount2Month") });
    }
  }
  return { ...env, params: { regions: said }, data: { rows: out }, note: ["listings of apartments whose asking price was raised, cut or left in the last month, as 리치고 counts them; the shares are of those three. More cut than raised is a buyer's market, but it is asking, not selling", ...(none.length > 0 ? [`none given for ${none.join(", ")}`] : [])].join(". ") };
}

const BUILDINGS: Record<string, InputField> = { complex: COMPLEX, pyeong: { type: "integer", description: "Only buildings with homes of this 평 (supply area)" } };
const VIEW: Readonly<Record<string, string>> = { river: "강", mountain: "산", park: "공원", sea: "바다", lake: "호수", stream: "하천" };
async function buildings(given: Args, ctx: ConnectorContext): Promise<Envelope> {
  const v = validateInput(BUILDINGS, given); if (!v.ok) return bad(v.errors.join("; "));
  const a = v.value as { complex: string; pyeong?: number }, got = await complexNamed(ctx, a.complex.trim()); if (!isFound(got)) return got;
  const env = await ctx.get(ID, `/v2/Danji/${got.of.id}/buildings`); if (!env.ok) return env;
  const best = await ctx.get(ID, `/v2/Danji/${got.of.id}/royal`), royal = best.ok ? body(best) : {}, floor = isRecord(royal.floor) ? royal.floor : {};
  const rank = new Map(rows(royal.royalDongs).map((r) => [String(r.dong ?? "").replace(/동$/, ""), num(r.rank)])), all = rows(body(env).dongs), sizes = [...new Set(all.flatMap((d) => rows(d.types).map((t) => num(t.pyeongType))))].filter((n): n is number => n !== null).sort((x, y) => x - y);
  if (a.pyeong !== undefined && !sizes.includes(a.pyeong)) return bad(`${got.of.name} has no homes of ${a.pyeong}평 at 리치고; it has ${sizes.join(", ")}.`);
  const list = all.filter((d) => a.pyeong === undefined || rows(d.types).some((t) => t.pyeongType === a.pyeong)).map((d) => {
    const e = isRecord(d.env) ? d.env : {}, gap = (m: unknown, n: unknown): string | null => (num(m) === null ? null : `${typeof n === "string" ? `${n} ` : ""}${String(m)} m`);
    return { building: String(d.dong ?? "").replace(/동$/, ""), best_rank: rank.get(String(d.dong ?? "").replace(/동$/, "")) ?? null, floors: num(d.floors), homes: rows(d.types).map((t) => `${String(t.pyeongType)}평 ${String(t.units)}`).join(", "), facing: e.facing ?? null, /* false also stands where the site does not know which way a building faces (37 of 46 of 마포래미안푸르지오) */ open_in_front: typeof e.frontOpen === "boolean" && (e.frontOpen || e.facing || num(e.frontMeters) !== null) ? e.frontOpen : null, building_in_front: num(e.frontMeters) === null ? null : `${String(e.frontMeters)} m, ${String(e.frontFloors ?? "?")} floors`,
      views: rows(e.views).map((w) => `${typeof w.name === "string" ? w.name : VIEW[String(w.kind)] ?? String(w.kind)} ${String(w.meters)} m${num(w.fromFloor) !== null && Number(w.fromFloor) > 1 ? ` from floor ${String(w.fromFloor)}` : ""}`).join(", ") || null, big_road: gap(e.roadMeters, e.roadName), railway: gap(e.railMeters, e.railName), listings: num(d.listings) };
  });
  // 로열동 that the list of buildings leaves out (전농동 래미안크레시티 103동 and 105동): named with the floors that are known.
  const named = new Set(all.map((d) => String(d.dong ?? "").replace(/동$/, ""))), tops = new Map(rows(royal.dongs).map((r) => [String(r.dong ?? "").replace(/동$/, ""), num(r.top)]));
  const absent = a.pyeong !== undefined ? [] : [...rank].filter(([n]) => !named.has(n)).map(([n, best_rank]) => ({ building: n, best_rank, floors: tops.get(n) ?? null, facing: null }));
  const shown = [...list, ...absent].sort((x, y) => (x.best_rank ?? 99) - (y.best_rank ?? 99));
  const why = body(env).royalReason;
  return { ...env, params: { complex: a.complex }, data: { complex: got.of, ...(num(floor.from) !== null ? { best_floors: `${String(floor.from)}-${String(floor.to)}` } : {}), ...(num(royal.premMinPct) !== null ? { best_cost_more_percent: `${String(royal.premMinPct)}-${String(royal.premMaxPct)}` } : {}), ...(typeof why === "string" ? { why_best: why } : {}), rows: shown }, note: [
    shown.length === 0 ? `리치고 has no buildings of ${got.of.name}` : `the buildings of ${got.of.name}${rank.size > 0 ? ", the 로열동 of 리치고 first (best_rank)" : "; 리치고 names no 로열동 here"}. Which are best and by how much is 리치고's estimate from prices; facing is mostly from listings; views and distances are worked out from maps, not seen from a window: trees and new buildings are not in them. big_road and railway stand only where one is near`, ...alsoNamed(got),
  ].join(". ") };
}

const ONBID: Record<string, InputField> = {
  region: { type: "string", description: "A 동, 읍 or 면 with its 구, 시 or 군 (\"강서구 화곡동\"), a 구, 시 or 군, or a whole 시·도 (\"서울\"). Needed unless item is given" },
  item: { type: "string", description: "One sale by its number (물건관리번호, \"2026-15750-001\"), with all its rounds" },
  kinds: { type: "array", items: { type: "string" }, description: "Only these: 아파트, 빌라, 오피스텔, 주택, 상가, 사무실, 공장, 창고, 숙박, 토지, 농지, 임야, or a kind as the answer names it. Left out: every kind of real estate" },
  price_max: { type: "integer", description: "The lowest bid now asked (최저입찰가), at most, in 원" },
  price_min: { type: "integer", description: "The lowest bid now asked, at least, in 원" },
  sort: { type: "string", default: "soonest", enum: ["soonest", "cheapest", "dearest", "lowest_percent"], words: { 마감임박순: "soonest", 싼순: "cheapest", 가격낮은순: "cheapest", 비싼순: "dearest", 저감률순: "lowest_percent", 감정가대비싼순: "lowest_percent" }, description: "soonest: the bidding that ends first; lowest_percent: the furthest below 감정가" },
  size: { type: "integer", default: 30, max: 500, description: "How many" },
};
const ONBID_KINDS: Readonly<Record<string, RegExp>> = { 아파트: /^아파트$/, 빌라: /^(다세대주택|연립주택|도시형생활주택)$/, 오피스텔: /^오피스텔$/, 주택: /주택$|주거용건물$/, 상가: /근린생활시설|판매시설|상업용|상가/, 사무실: /업무시설|사무실|상업용빌딩/, 공장: /공장/, 창고: /창고/, 숙박: /숙박|콘도미니움/, 토지: /^(대지|전|답|과수원|임야|잡종지|도로|하천|유지|구거|양어장|염전|제방|묘지|기타토지|.*용지)$/, 농지: /^(전|답|과수원)$/ };
const MOVABLE = /유가증권|승용차|화물차|승합차|기타차량|특수차|상표권|특허|경유|휘발유|기계|회원권|선박|동산$/;
const FULL_SIDO: Readonly<Record<string, readonly string[]>> = { 서울: ["서울특별시"], 부산: ["부산광역시"], 대구: ["대구광역시"], 인천: ["인천광역시"], 대전: ["대전광역시"], 울산: ["울산광역시"], 세종: ["세종특별자치시"], 경기: ["경기도"], 강원: ["강원특별자치도"], 충북: ["충청북도"], 충남: ["충청남도"], 전북: ["전북특별자치도"], 광주: ["전남광주통합특별시", "광주광역시"], 전남: ["전남광주통합특별시", "전라남도"], 경북: ["경상북도"], 경남: ["경상남도"], 제주: ["제주특별자치도"] };
const SIDO_OF: Readonly<Record<string, string>> = { 11: "서울", 26: "부산", 27: "대구", 28: "인천", 29: "광주", 30: "대전", 31: "울산", 36: "세종", 41: "경기", 42: "강원", 51: "강원", 43: "충북", 44: "충남", 45: "전북", 52: "전북", 46: "전남", 47: "경북", 48: "경남", 50: "제주" };
const GWANGJU = /^(동구|서구|남구|북구|광산구)$/, FIRST_READ = 8;
const oneLine = (x: unknown, most: number): string | undefined => { const t = typeof x === "string" ? x.replace(/\s+/g, " ").trim() : ""; return t === "" ? undefined : t.length > most ? `${t.slice(0, most)}…` : t; };
/** What only the page of one sale has. The list's failCount is 0 for sales that failed five times (2026-16151-002 on 2026-12-31, against 온비드 itself), so they are counted in the rounds. */
function onbidMore(d: Row): Row {
  const rounds = rows(d.rounds), failed = rounds.filter((r) => r.status === "유찰").length, terms = isRecord(d.bidTerms) ? d.bidTerms : {}, share = /지분/.test(`${String(terms.propertyDivision ?? "")} ${String(d.cltrNm ?? "")} ${String(d.usageDesc ?? "")} ${String(d.specialConditions ?? "")}`);
  return { failures: failed, ...(failed >= 19 ? { failures_note: "at least: the site keeps the last 20 rounds" } : {}), building: oneLine(d.buildingAreaText, 60) ?? null, land: oneLine(d.landAreaText, 60) ?? null, ...(share ? { share: "지분 is spoken of: it may be a part of the property only" } : {}), ...(/인수조건변경|반환청구권을 포기/.test(String(d.specialConditions ?? "")) ? { lease_given_up: "the guarantee corporation gives up its claim on the buyer (임차권 인수조건변경)" } : {}) };
}
async function onbid(given: Args, ctx: ConnectorContext): Promise<Envelope> {
  const v = validateInput(ONBID, given); if (!v.ok) return bad(v.errors.join("; "));
  const a = v.value as { region?: string; item?: string; kinds?: unknown[]; price_max?: number; price_min?: number; sort: string; size: number };
  const row = (r: Row): Row => ({ item: r.cltrMngNo, bidding_ends: String(r.bidEndAt ?? "").slice(0, 16).replace("T", " ") || null, address: String(r.addr ?? r.cltrNm ?? "").replace(/\s+/g, " ").trim(), kind: r.usageType, appraised: num(r.appraisedPrice), lowest_bid: num(r.lowestBidPrice), percent_of_appraised: num(r.lowRatioPct) });
  const warn = "공매 is no court auction: no 인도명령 (a buyer has to sue to clear a tenant), and tenants or claims the buyer takes over are not judged here, nor does it always say when only a share (지분) is for sale: read the notice at 온비드 (onbid.co.kr) under the number before bidding, the more so when the price is far below 감정가 (as a rule somebody is left to be paid) or a flat has only a few ㎡ (a share)";
  if (a.item !== undefined) {
    const id = a.item.trim(); if (!/^\d{4}-\d{3,7}-\d{3}$/.test(id)) return bad(`item is a 물건관리번호 such as 2026-15750-001; "${id}" is none.`);
    const env = await ctx.get(ID, `/v2/Onbid/items/${id}`); if (!env.ok) return env;
    const d = isRecord(env.data) ? env.data : {}; if (d.cltrMngNo === undefined) return bad(`리치고 has no 공매 "${id}".`);
    return { ...env, params: { item: id }, data: { ...row(d), state: d.statusName, ...onbidMore(d), deposit: num(d.depositAmount), asked_by: d.requestOrgNm, sold_by: d.orgNm, property: d.propertyKind, claims_until: day(d.distributionDeadline), where: oneLine(d.locationDesc, 400), use: oneLine(d.usageDesc, 300), conditions: oneLine(d.specialConditions, 1200), rounds: rows(d.rounds).map((r) => ({ round: r.round, ends: day(r.bidEndAt), lowest_bid: num(r.lowestBidPrice), percent_of_appraised: num(r.lowRatioPct), state: r.status, ...(num(r.soldPrice) ? { sold_for: num(r.soldPrice) } : {}) })) }, note: `prices in 원. rounds: 입찰예정 ones are still to come, each lower than the one before if nobody bids. ${warn}` };
  }
  if (a.region === undefined || a.region.trim() === "") return bad("region is needed: a 구, 시, 군 or 시·도 (or item, the number of one sale).");
  const at = await placeOf(ctx, a.region, true); if (!isPlace(at)) return at;
  // "강서구 화곡동" comes back by that name, without its 시·도: the code tells it.
  const parts = at.name.split(/\s+/), said = Object.keys(FULL_SIDO).find((k) => parts[0] === k || FULL_SIDO[k]!.includes(parts[0]!)), words = (said === undefined ? parts : parts.slice(1)).filter((w) => w !== "세종시"), short = said ?? SIDO_OF[at.codes[0]?.slice(0, 2) ?? ""]; if (short === undefined) return bad(`region "${a.region}": name its 시·도 too ("경기 고양시").`);
  const kinds: ((k: string) => boolean)[] = (a.kinds ?? []).map((k) => { const s = String(k).replace(/\s/g, ""), of = ONBID_KINDS[s]; return of === undefined ? (x: string) => x === s : (x: string) => of.test(x); });
  const one = words.find((w) => /[구군]$/.test(w)), district = one === undefined ? undefined : words.slice(0, words.indexOf(one) + 1).join(" "), now = `${kst(ctx)}T${new Date(ctx.now() + 9 * 3_600_000).toISOString().slice(11, 19)}`;
  const all: Row[] = [], had = new Set<string>(); let env: Envelope = bad("nothing was asked"), cut = false;
  for (const sido of FULL_SIDO[short]!) for (let page = 1; ; page++) {
    env = await ctx.get(ID, "/v2/Onbid/items", { method: "POST", body: { sido, ...(district !== undefined ? { sigungu: district } : {}), ...(a.price_min !== undefined ? { minPrice: a.price_min } : {}), ...(a.price_max !== undefined ? { maxPrice: a.price_max } : {}), onlyAnalyzed: false, sort: "deadline", page, size: 100 } }); if (!env.ok) return env;
    // Those still open come first, then those that are over: 13,564 in all on 2026-12-31, 1,804 of them open.
    const got = rows(isRecord(env.data) ? env.data.items : undefined), open = got.filter((r) => String(r.bidEndAt ?? "") >= now);
    // 화곡동 on 2026-12-31: 49 of the 68 told as open were sold or called off, none of them at 온비드 any more; 온비드 stars out the name of those.
    for (const r of open) if (!/\*{4,}/.test(String(r.cltrNm ?? "")) && !had.has(String(r.cltrMngNo))) { had.add(String(r.cltrMngNo)); all.push(r); }
    if (got.length < 100 || open.length === 0) break; if (page === 12) { cut = true; break; }
  }
  const there = all.filter((r) => { const kind = String(r.usageType ?? ""), sgg = String(r.sigungu ?? ""), text = `${sgg} ${String(r.addr ?? r.cltrNm ?? "")}`.split(/[\s,()]+/);
    return !MOVABLE.test(kind) && (words.length > 0 || (short !== "광주" && short !== "전남") || GWANGJU.test(sgg) === (short === "광주")) && words.every((w) => text.includes(w)); }), alike = (a.kinds ?? []).some((k) => /빌라|다세대|연립/.test(String(k))) ? there.filter((r) => r.usageType === "기타주거용건물").length : 0;
  const here = there.filter((r) => kinds.length === 0 || kinds.some((k) => k(String(r.usageType ?? ""))));
  const by = (k: string, up: boolean) => (x: Row, y: Row): number => { const m = num(x[k]), n = num(y[k]); return m === null ? (n === null ? 0 : 1) : n === null ? -1 : up ? m - n : n - m; };
  if (a.sort === "cheapest" || a.sort === "dearest") here.sort(by("lowestBidPrice", a.sort === "cheapest")); if (a.sort === "lowest_percent") here.sort(by("lowRatioPct", true));
  const shown = here.slice(0, a.size), more = new Map<string, Row>(); for (const r of shown.slice(0, FIRST_READ)) { const e = await ctx.get(ID, `/v2/Onbid/items/${String(r.cltrMngNo)}`); if (e.ok && isRecord(e.data)) more.set(String(r.cltrMngNo), onbidMore(e.data)); }
  const count = new Map<string, number>(); for (const r of here) count.set(String(r.usageType), (count.get(String(r.usageType)) ?? 0) + 1);
  return { ...env, params: { region: at.name, ...(a.kinds !== undefined ? { kinds: a.kinds } : {}) }, data: { total: here.length, by_kind: Object.fromEntries([...count].sort((x, y) => y[1] - x[1])), rows: shown.map((r) => ({ ...row(r), ...more.get(String(r.cltrMngNo)) })) }, note: [here.length === 0 ? `no 공매 with bids to come in ${at.name}${a.kinds !== undefined ? ` of the kinds ${a.kinds.map(String).join(", ")}` : ""}` : `공매 (온비드, seized for tax: 압류재산) with bids to come in ${at.name}: ${shown.length} of ${here.length}, prices in 원`,
    ...(alike > 0 ? [`${alike} more are filed as 기타주거용건물, among them flats of 다세대: kinds: ["기타주거용건물"] shows them`] : []), ...(more.size > 0 ? [`failures, areas and 지분 are read for the first ${more.size}; a row without them has them under item: "<its number>", with every round to come`] : []), ...(cut ? ["the list was cut at 1,200: name one 구 or 시"] : []), warn, "court auctions (경매) are richgosite_auctions"].join(". ") };
}
/** The steps of a 재건축 or 재개발 as the site numbers them, and of a railway: seen on its pages on 2026-12-31 (한남3구역 at 9, the 9호선 to 풍양 at 4 "기공 - 착공", 인덕원동탄선 at 5 "완료 - 개통", 강북횡단선 at 2); 1 and 3 of a railway go by its dates. */
const REBUILD_STEPS = ["기본계획 수립", "안전진단", "정비구역 지정", "추진위원회 승인", "조합설립 인가", "사업시행 인가", "관리처분 인가", "철거 신고", "착공 및 분양", "준공 및 청산"];
const RAIL_STEPS = ["노선 계획", "예비타당성조사", "기본계획", "착공 준비 (no ground broken yet)", "공사 중 (not open yet)"];
const MOST_PLANS = 14;
const dotted = (x: unknown): string | undefined => { const m = /^(\d{4})\D(\d\d)\D(\d\d)/.exec(String(x ?? "")); return m === null || m[1] === "1900" ? undefined : `${m[1]!}-${m[2]!}-${m[3]!}`; };
/** What a planned work is and how far it has come, from its own page. 강일 도시개발, finished in 2024, was told as planned beside 미사강변푸르지오. */
function stageOf(kind: string, d: Row, today: string): Row {
  const c = isRecord(d.constructionInfo) ? d.constructionInfo : isRecord(d.constructInfo) ? d.constructInfo : {}, now = isRecord(d.currentState) ? d.currentState : isRecord(d.currentStateDto) ? d.currentStateDto : {}, step = num(now.businessStep);
  const some = (o: Row): Row => Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined && v !== null && v !== "" && v !== 0));
  if (kind.includes("지하철")) { const line = isRecord(d.lineInfo) ? d.lineInfo : {}; return some({ line: typeof c.name === "string" ? c.name : line.laneName, stage: step === null ? undefined : RAIL_STEPS[step - 1], last_step_done: dotted(now.recentStepEndDate) }); }
  if (/재건축|재개발/.test(kind)) return some({ stage: step === null ? undefined : `${REBUILD_STEPS[step - 1] ?? `step ${step}`} 단계`, last_step_done: typeof d.lastStepInfo === "string" ? d.lastStepInfo : undefined, homes: num(c.totalHouseholds), builder: Object.hasOwn(c, "constructor") ? c.constructor : undefined, ...(step !== null && step > REBUILD_STEPS.length ? { finished: true } : {}) });
  if (kind.includes("기타")) { const built = dotted(c.constructDate), begun = dotted(c.startConstructionDate); return some({ use: c.mainPurposeName, floor_area_m2: num(c.grossArea), stage: built !== undefined && built <= today ? "준공" : begun !== undefined ? "공사 중" : c.constructionStatus, permitted: dotted(c.permissionDate), begun, ...(built !== undefined && built <= today ? { finished: true } : {}) }); }
  const said = String(c.businessStep ?? ""), end = dotted(c.businessEndDate), over = (/준공/.test(said) && !/부분/.test(said)) || c.comments === "완공";
  return some({ stage: over ? "준공" : said || undefined, from: dotted(c.businessStartDate), to: end, homes: num(c.plannedHouseholds), ...(over ? { finished: true } : {}) });
}
async function plans(given: Args, ctx: ConnectorContext): Promise<Envelope> {
  const v = validateInput({ complex: COMPLEX }, given); if (!v.ok) return bad(v.errors.join("; "));
  const said = String(v.value.complex).trim(), got = await complexNamed(ctx, said); if (!isFound(got)) return got;
  const env = await ctx.get(ID, `/api/data/goodnews/aroundDanji/${got.of.id}/1000`); if (!env.ok) return env;
  const near = rows(body(env).subTypeInfos).sort((x, y) => (Number(x.distance) || 0) - (Number(y.distance) || 0)), today = kst(ctx);
  // A line has one page for all its stations; of a 리모델링 the site gives none.
  const pageOf = (r: Row): string | undefined => { const of = `${String(r.type)} ${String(r.subType)}`, id = of.includes("지하철") ? r.subId : r.id; return typeof id !== "string" || id === "" ? undefined : of.includes("지하철") ? `subway/${id}` : of.includes("재건축") ? `rebuilding/${id}` : of.includes("재개발") ? `redevelop/${id}` : of.includes("도로") ? `road/${id}` : of.startsWith("택지") ? `jigu/${id}` : of.startsWith("기타") ? `newConstruction/${id}` : undefined; };
  const pages = [...new Set(near.flatMap((r) => pageOf(r) ?? []))].slice(0, MOST_PLANS), read = new Map<string, Row>(); let unread = 0;
  for (let i = 0; i < pages.length; i += 4) await Promise.all(pages.slice(i, i + 4).map(async (p) => { const e = await ctx.get(ID, `/api/data/goodnews/${p}`); if (e.ok) read.set(p, body(e)); else unread++; }));
  const list = near.map((r): Row => { const kind = [r.type, r.subType, r.leafType].filter((x) => typeof x === "string" && x !== "").join(" "), d = read.get(pageOf(r) ?? ""); return { what: r.name, kind, metres: num(r.distance) === null ? null : Math.round(Number(r.distance)), ...(d === undefined ? {} : stageOf(kind, d, today)) }; });
  const done = list.filter((r) => r.finished === true).map(({ finished: _f, ...r }) => r), open = list.filter((r) => r.finished !== true);
  return { ...env, params: { complex: said }, data: { complex: got.of, rows: open, ...(done.length > 0 ? { finished: done } : {}) }, note: [`${open.length === 0 ? "none: " : ""}호재: railways, roads, new towns, 재건축 and 재개발 planned or under way within 1 km of ${got.of.name}, as 리치고 lists them (straight distance). stage is the step it is AT now, last_step_done the one behind it with its day; 예비타당성조사 means that nothing is decided, and the site does not say when a line failed it: look in the news before calling it a plan. An opening year is not here: naverland_around has it for lines being built, the news for the others`,
    ...(done.length > 0 ? [`finished: ${done.length} the site still lists though they are done: tell them as no plan`] : []), ...(unread > 0 || pages.length < new Set(near.flatMap((r) => pageOf(r) ?? [])).size ? ["rows without stage: their page was not read or gives none"] : []), ...alsoNamed(got)].join(". ") };
}

async function residents(given: Args, ctx: ConnectorContext): Promise<Envelope> {
  const v = validateInput({ complex: COMPLEX }, given); if (!v.ok) return bad(v.errors.join("; "));
  const said = String(v.value.complex).trim(), got = await complexNamed(ctx, said); if (!isFound(got)) return got;
  const env = await ctx.get(ID, `/api/data/danji/income/${got.of.id}`); if (!env.ok) return env;
  const b = body(env); if (Object.keys(b).length === 0) return { ...env, params: { complex: said }, data: { complex: got.of, rows: [] }, note: [`리치고 has no such figures for ${got.of.name}`, ...alsoNamed(got)].join(". ") };
  // The page covers the sum of the income ("XXXX만원") and shows how it ranks: what it covers is not given here either.
  const level = (k: string): Row => ({ top_percent_sido: num(b[`${k}SdRank`]), top_percent_sigungu: num(b[`${k}SggRank`]) });
  const list = ([["income", "가구 소득"], ["memeLoan", "주택담보대출"], ["jeonseLoan", "전세대출"], ["credLoan", "신용대출"]] as const).filter(([k]) => num(b[k]) !== null).map(([k, what]) => ({ what, "만원": k === "income" ? null : Math.round(Number(b[k]) / 10), ...level(k) }));
  const ages = Object.fromEntries([10, 20, 30, 40, 50, 60, 70, 80, 90].flatMap((n) => { const x = num(b[`age${n}Rate`]); return x === null ? [] : [[`${n}s`, x]]; }));
  return { ...env, params: { complex: said }, data: { complex: got.of, rows: list, ages_percent: ages, ...(Array.isArray(b.jobTop3) ? { most_common_jobs: b.jobTop3 } : {}) }, note: ["who lives there, as 리치고 has it: averages and estimates, not a count of each home. top_percent_sido 16 is the top 16 in 100 of its 시·도. 리치고 covers the sum of the income on its page and shows only how it ranks, so it is not here", ...alsoNamed(got)].join(". ") };
}

// What the board sorts by, as the site calls it. Its own scores of how undervalued or how strong a place is are 리치고's opinion, and its 시가총액 runs over (2147483647): not offered.
interface By { category: string; unit: string; per?: "month" | "peak"; regions?: boolean; complexes?: boolean; also?: string; period?: string; levels?: readonly string[]; opinion?: true }
const ORDERS: Readonly<Record<string, By>> = {
  listings: { category: "OPENGOODS_VOLUME", unit: "매물 (for regions the daily average of the period, for complexes of now)", per: "month", regions: true, complexes: true, also: "change_percent" },
  listings_change: { category: "OPENGOODS_VOLUME_RATE", unit: "% more or fewer 매물 (daily average) than in the period before", per: "month", regions: true, also: "listings" },
  trades: { category: "TRANSACTION_VOLUME", unit: "trades in the period", per: "month", regions: true, complexes: true, also: "change_percent" },
  trades_change: { category: "TRANSACTION_VOLUME_RATE", unit: "% more or fewer trades than in the period before", per: "month", regions: true, also: "trades" },
  months_of_supply: { category: "", unit: "매물소화: 매물 divided by the trades of a month, how many months the homes for sale would last; few months is a market where homes sell, many one where they stand", per: "month", regions: true },
  price_change: { category: "PRICE_RATE", unit: "% change of 리치고's price in the period", per: "month", regions: true, complexes: true },
  price_per_pyeong: { category: "PYEONG_PRICE", unit: "만원 a 평", regions: true, complexes: true },
  jeonse_ratio: { category: "JEONSE_PRICE_RATE", unit: "전세 in % of the sale price", regions: true, complexes: true },
  gap: { category: "GAP_PRICE", unit: "만원 between sale and 전세 price", regions: true, complexes: true },
  fall_from_peak: { category: "MDD", unit: "% below the highest price of the last 5 years", per: "peak", complexes: true },
  official_price: { category: "PUBLISHED_PRICE", unit: "공시가격, 만원", complexes: true },
  households: { category: "HOUSEHOLDS", unit: "homes", complexes: true },
  age: { category: "CONSTRUCT_YEAR", unit: "years since completion", complexes: true },
  floor_area_ratio: { category: "FLOOR_AREA", unit: "용적률, %", complexes: true },
  unsold: { category: "UNSOLD_COUNT", unit: "미분양 homes", regions: true },
  population: { category: "POPULATION", unit: "people", per: "month", regions: true, also: "change_percent" },
  jobs: { category: "JOB_COUNT", unit: "people at work there", regions: true },
  salary: { category: "YEARLY_SALARY", unit: "average pay a year, 만원", regions: true },
  price_power: { category: "PRICE_RISE_POWER", unit: "가격상승힘, points of 100: 리치고's own score of how much prices may rise there", regions: true, levels: ["시도", "시군구"], opinion: true },
  cheap_to_jeonse: { category: "UNDERVALUED_SCORE_JEONSE", unit: "전세대비 저평가지수, %: above 0 is cheap against its 전세 of the last 5 years, below 0 dear", regions: true, period: "YEAR_5", opinion: true },
  invest_score: { category: "", unit: "투자점수, points of 100, by 리치고's own checklist (monthly)", regions: true, levels: ["시도", "시군구"], opinion: true },
  forecast_score: { category: "", unit: "예측점수, points of 100, by 리치고's own forecasting model", regions: true, levels: ["시도", "시군구"], opinion: true },
  affordability: { category: "UNDERVALUED_SCORE_HAI", unit: "주택구매력지수, points: the higher, the lighter a home weighs on the pay of those who live there", regions: true, levels: ["시도"], opinion: true },
};
/** The ministry counts 미분양 by 시: 리치고 shows all of 천안's 6,847 for 동남구 and again for 서북구, and the 구 of 창원 added up were five times the city. */
const WARD = /[가-힣]+시 [가-힣]+구$/, WHOLE_CITY = "unsold (미분양) of a 구 of a 시 (수원, 창원, 천안 ...) is the count of the WHOLE 시, the same for each of its 구: do not add or compare them";
const BY_WORDS = { 매물소화: "months_of_supply", 매물소화율: "months_of_supply", 소화기간: "months_of_supply", 투자점수: "invest_score", 투자: "invest_score", 예측점수: "forecast_score", 가격상승힘: "price_power", 저평가: "cheap_to_jeonse", 전세대비저평가: "cheap_to_jeonse", 전세대비저평가지수: "cheap_to_jeonse", 주택구매력: "affordability", 주택구매력지수: "affordability", 매물: "listings", 매물수: "listings", 매물증감: "listings_change", 거래량: "trades", 거래증감: "trades_change", 상승률: "price_change", 가격변동: "price_change", 평당가: "price_per_pyeong", 전세가율: "jeonse_ratio", 갭: "gap", 갭투자: "gap", 하락률: "fall_from_peak", 고점대비: "fall_from_peak", 공시가격: "official_price", 세대수: "households", 연식: "age", 용적률: "floor_area_ratio", 미분양: "unsold", 인구: "population", 일자리: "jobs", 연봉: "salary" };
const PERIODS: Readonly<Record<number, string>> = { 1: "MONTH_1", 3: "MONTH_3", 6: "MONTH_6", 12: "YEAR_1", 24: "YEAR_2", 36: "YEAR_3" };
const RANKED: Record<string, InputField> = {
  of: { type: "string", required: true, enum: ["regions", "complexes"], words: { 지역: "regions", 단지: "complexes", 아파트: "complexes" }, description: "regions: 시·도, 구 or 동 against each other; complexes: apartments against each other" },
  by: { type: "string", required: true, enum: Object.keys(ORDERS), words: BY_WORDS, description: `regions: ${Object.keys(ORDERS).filter((k) => ORDERS[k]!.regions).join(", ")}. complexes: ${Object.keys(ORDERS).filter((k) => ORDERS[k]!.complexes).join(", ")}` },
  region: { type: "string", default: "전국", description: "Inside which: 전국, a 시·도 (\"경기\"), a 구, 시 or 군 (\"성남시 분당구\") or, for complexes, a 동 (\"송파구 잠실동\")" },
  level: { type: "string", enum: ["시도", "시군구", "동"], words: { 구: "시군구", 시: "시군구", 군: "시군구", 읍면동: "동" }, description: "regions: a row for each of these. Left out: 전국 and a 시·도 give 시군구, a 구 gives 동" },
  lowest_first: { type: "boolean", default: false, description: "The smallest first: the largest fall of price_change, the smallest gap, the newest by age" },
  months: { type: "integer", default: 1, description: "The period of listings, trades, changes and prices: 1, 3, 6, 12, 24 or 36 months to now" },
  deal: { type: "string", default: "sale", enum: ["sale", "jeonse"], words: { 매매: "sale", 전세: "jeonse" }, description: "Of sales or of 전세: for listings, trades and price_change" },
  pyeong: { type: "integer", description: "complexes: homes of this size, by tens (20 is 20 to 29 평)" },
  households_min: { type: "integer", description: "complexes: with at least this many homes" },
  built_within: { type: "integer", description: "complexes: completed in the last so many years" },
  size: { type: "integer", default: 30, max: 300, description: "How many" },
};
interface Inside { name: string; sd: string; sgg: string; emd: string; codes?: string[] }
/** The names the board asks by, from the site's own list of regions. */
async function insideOf(ctx: ConnectorContext, said: string): Promise<Inside[] | Envelope> {
  const text = said.trim().replace(/\s+/g, " "); if (/^(?:전국|전체|)$/.test(text)) return [{ name: "전국", sd: "", sgg: "", emd: "" }];
  const bare = /^(?:전남|전라남도|전남광주(?:통합특별시)?)$/.test(text) ? "전남광주" : text.replace(/(?:특별자치|광역|특별)?[시도]$/, "").replace(/^충청([남북])$/, "충$1").replace(/^경상([남북])$/, "경$1").replace(/^전라북$/, "전북");
  if (bare === "전남광주" || (PROVINCES[bare] !== undefined && text !== "광주시")) return [{ name: bare, sd: bare, sgg: "", emd: "" }];
  const at = await placeOf(ctx, text, true); if (!isPlace(at)) return at;
  const out: Inside[] = [];
  for (const code of at.codes.slice(0, 6)) {
    const env = await ctx.get(ID, `/api/data/bjd/family/${code}`); if (!env.ok) return env;
    const me = isRecord(body(env).myself) ? body(env).myself as Row : {}; if (typeof me.sd !== "string") return bad(`리치고 has no region "${said}".`);
    out.push({ name: at.name, sd: me.sd, sgg: String(me.sgg ?? ""), emd: String(me.emd ?? "") });
  }
  return out;
}
/** The two scores 리치고 Pro shows for a region: they are on no board, so the regions are read one by one. */
/**
 * 리치고 has 27.81 with no change at all where it has no forecast: on 2026-12-31 at 17 of the 272 regions, the 군 without prices
 * and the 구 of 인천 and 화성시 made that year (영종구 at 90.6 of 투자점수). Told as a score it ranked them last in the country.
 */
const forecastOf = (p: Row): number | null => (num(p.changeRate1m) === 0 && num(p.changeRate6m) === 0 && num(p.changeRate12m) === 0 ? null : num(p.score));
async function scoreRanking(ctx: ConnectorContext, a: { by: string; region: string; level?: string; lowest_first: boolean; size: number }, inside: Inside[]): Promise<Envelope> {
  const whole = inside[0]!.sd === "", level = a.level ?? (whole ? "시도" : "시군구"), by = ORDERS[a.by]!;
  if (inside.length > 1 || inside[0]!.sgg !== "") return bad(`${a.by} ranks the 시·도 of 전국 or the 시·군·구 of one 시·도; one 구 alone is richgosite_region_report.`, [`use: richgosite_region_report({region: "${a.region}"})`]);
  if (whole && level !== "시도") return bad(`${a.by} by 시군구 is read for one 시·도 at a time.`, ["region: \"서울\"", "region: \"경기\""]);
  let code = "0000000000"; if (!whole) { const at = await regionCode(ctx, a.region); if (!isRegion1(at)) return at; code = at.code; }
  const env = await ctx.get(ID, `/api/data/area-detail/children/${code}`); if (!env.ok) return env;
  const kids = rows(body(env).childAreaInfos).map((r) => ({ name: String(r.name ?? ""), predict: (isRecord(r.predictInfo) ? r.predictInfo : {}) as Row })).filter((r) => typeof r.predict.bjdCode === "string"); let missed = 0;
  const list: Row[] = []; for (const r of kids) {
    if (a.by === "forecast_score") { const f = forecastOf(r.predict); if (f === null) missed++; list.push({ region: r.name, forecast_score: f }); continue; }
    const e = await inTurn(ctx, `/api/data/checklist/region/time-series/invest-score/${String(r.predict.bjdCode)}`), l = e.ok && isRecord(e.data) ? rows(e.data.result).filter((x) => num(x.investScore) !== null) : [], x = l.at(-1); if (x === undefined) missed++;
    list.push({ region: r.name, invest_score: num(x?.investScore), grade: num(x?.grade), a_year_before: num(l.at(-13)?.investScore), as_of: x === undefined ? null : String(x.date).slice(0, 7) });
  }
  const order = a.lowest_first ? 1 : -1, value = (r: Row): number | null => num(r[a.by]); list.sort((x, y) => { const m = value(x), n = value(y); return m === null ? (n === null ? 0 : 1) : n === null ? -1 : order * (m - n); });
  return { ...env, params: { of: "regions", by: a.by, region: a.region }, data: { rows: list.slice(0, a.size) }, note: `${whole ? "the 시·도" : `the 시·군·구 of ${a.region}`} by ${a.by}, ${a.lowest_first ? "lowest" : "highest"} first: ${by.unit}. It is 리치고's opinion and not a fact: say so, and set prices, trades and supply beside it (richgosite_region_report has them for one region)${missed > 0 ? `. ${missed} ${a.by === "forecast_score" ? "have no forecast at 리치고 (null), as 군 without prices and 구 made lately" : "could not be read this time"} and stand last` : ""}` };
}
/** 매물소화 of each region, from the site's two boards of 매물 and of trades over the same length of time. */
async function supplyRanking(ctx: ConnectorContext, given: Args, a: { region: string; lowest_first: boolean; months: number; size: number }): Promise<Envelope> {
  const board = async (by: string): Promise<{ env: Envelope; of: Map<string, number> }> => {
    const env = await ranking({ ...given, by, size: 300, lowest_first: false, deal: "sale" }, ctx), got = isRecord(env.data) ? rows(env.data["rows"]) : [];
    return { env, of: new Map(got.flatMap((r) => num(r[by]) === null ? [] : [[String(r["region"]), Number(r[by])] as const])) };
  };
  const listed = await board("listings"); if (!listed.env.ok) return listed.env;
  const sold = await board("trades"); if (!sold.env.ok) return sold.env;
  const list: Row[] = [], none: string[] = [];
  for (const [region, homes] of listed.of) { const trades = sold.of.get(region) ?? 0; if (trades <= 0) none.push(region); else list.push({ region, months_of_supply: tenth(homes / (trades / a.months)), listings: homes, trades }); }
  list.sort((x, y) => (a.lowest_first ? 1 : -1) * (Number(x.months_of_supply) - Number(y.months_of_supply)));
  const asOf = (e: Envelope): string => /as of ([0-9-]+)/.exec(String(e.note))?.[1] ?? "";
  return { ...listed.env, params: { of: "regions", by: "months_of_supply", region: a.region }, data: { rows: list.slice(0, a.size) }, note: [
    `매물소화 of ${a.region}, ${a.lowest_first ? "fewest" : "most"} months first: listings (the daily average of the ${a.months === 1 ? "month" : `${a.months} months`} to ${asOf(listed.env)}) divided by the sales a month (${a.months === 1 ? "the month" : `${a.months} months`} to ${asOf(sold.env)}, a month earlier so that most are reported): worked out here from 리치고's two boards`,
    "one home put up by several 중개사 is counted more than once in the 매물, so compare regions with each other and with their own past rather than read it as a date", a.months === 1 ? "a small 군 or 동 has few sales in one month: months: 3 is steadier" : undefined,
    none.length > 0 ? `no sale in that time, so not ranked: ${none.slice(0, 20).join(", ")}` : undefined].filter(Boolean).join(". ") };
}
async function ranking(given: Args, ctx: ConnectorContext): Promise<Envelope> {
  const v = validateInput(RANKED, given); if (!v.ok) return bad(v.errors.join("; "));
  const a = v.value as { of: "regions" | "complexes"; by: string; region: string; level?: string; lowest_first: boolean; months: number; deal: string; pyeong?: number; households_min?: number; built_within?: number; size: number }, by = ORDERS[a.by]!, homes = a.of === "complexes";
  if (by[a.of] !== true) return bad(`리치고 ranks ${a.of} by ${Object.keys(ORDERS).filter((k) => ORDERS[k]![a.of]).join(", ")}, not by ${a.by}.`);
  if (PERIODS[a.months] === undefined) return bad("months is 1, 3, 6, 12, 24 or 36.");
  if (!homes && (a.pyeong !== undefined || a.households_min !== undefined || a.built_within !== undefined)) return bad("pyeong, households_min and built_within go with of: \"complexes\".");
  const inside = await insideOf(ctx, a.region); if (!Array.isArray(inside)) return inside;
  const first = inside[0]!, level = a.level ?? (by.levels?.length === 1 ? by.levels[0]! : first.sgg !== "" ? "동" : "시군구");
  if (!homes && by.levels !== undefined && !by.levels.includes(level)) return bad(`리치고 gives ${a.by} by ${by.levels.join(" and ")} only, not by ${level}.`, [`level: "${by.levels.at(-1)!}", region: "전국"`]);
  if (!homes && first.emd !== "") return bad(`${a.region} is a 동, and regions are ranked inside a 구, a 시·도 or 전국.`, [`region: "${first.sgg}"`]);
  if (a.by === "invest_score" || a.by === "forecast_score") return scoreRanking(ctx, a, inside);
  if (a.by === "months_of_supply") return supplyRanking(ctx, given, a);
  // The board counts trades of a complex under another name than those of a region.
  const category = homes && a.by === "trades" ? "TRADING_VOLUME" : by.category, all: Row[] = []; let env: Envelope = bad("nothing was asked"), day0: unknown, more = false;
  for (const p of inside) for (let offset = 0; offset < a.size; offset += 100) {
    env = await ctx.get(ID, `/api/data/ranking/${homes ? "danji" : "region"}`, { method: "POST", body: {
      rankingType: homes ? "danji" : "region", offset, limit: Math.min(100, a.size - offset), sort: a.lowest_first ? "ASC" : "DESC", rankingCategory: category, viewLevel: { 시도: "SD", 시군구: "SGG", 동: "EMD" }[level], tradeType: a.deal === "jeonse" ? "Jeonse" : "Meme",
      sd: p.sd, sgg: p.sgg, emd: p.emd, pyeong: a.pyeong === undefined ? [] : [`RANGE_${Math.min(70, Math.floor(a.pyeong / 10) * 10)}`], period: by.period ?? (by.per === "peak" ? "MDD_YEAR_5" : PERIODS[a.months]), ...(homes ? {} : { population: { min: 0, max: 99_999_999 } }),
      ...(a.households_min !== undefined ? { households: { min: a.households_min, max: 99_999 } } : {}), ...(a.built_within !== undefined ? { constructYear: { min: 0, max: a.built_within } } : {}),
    } }); if (!env.ok) return env;
    const b = body(env), got = rows(b.rankingList); all.push(...got); day0 = b.basicDate; more = b.isFinal !== true; if (!more || got.length === 0) break;
  }
  const value = (r: Row): number | null => { const n = Number(r.value); return r.value === null || r.value === "" || !Number.isFinite(n) ? null : a.by === "age" ? tenth(n / 12) : n; };
  const order = a.lowest_first ? 1 : -1, list = (inside.length > 1 ? all.sort((x, y) => order * ((value(x) ?? 0) - (value(y) ?? 0))) : all).slice(0, a.size).map((r) => {
    const second = r.subValue === null || r.subValue === undefined || r.subValue === "" ? null : Number(r.subValue);
    return { ...(homes ? { name: r.danji, where: [r.sd, r.sgg, r.emd].filter(Boolean).join(" "), households: num(r.houseHolds), id: r.danjiId } : { region: [r.sd, /전체$/.test(String(r.sgg ?? "")) ? "" : r.sgg, level === "동" ? r.emd : ""].filter(Boolean).join(" ") || PROVINCE_OF[String(r.bjdCode).slice(0, 2)] }), [a.by]: value(r), ...(!homes && by.also !== undefined && second !== null ? { [by.also]: second } : {}) };
  });
  const dated = by.per === "month" ? `, over the last ${a.months} month${a.months === 1 ? "" : "s"}` : "";
  return { ...env, params: { of: a.of, by: a.by, region: a.region }, data: { rows: list }, note: [
    list.length === 0 ? `리치고 ranks nothing for this in ${first.name}` : `${homes ? "apartment complexes" : `regions (${level})`} of ${inside.length > 1 ? a.region : first.name} by ${a.by}${dated}, ${a.lowest_first ? "smallest" : "largest"} first: ${by.unit}${a.deal === "jeonse" ? ", 전세" : ""}; as of ${String(day0 ?? "")}`,
    ...(more && list.length >= a.size ? [a.size < 300 ? "there are more: size up to 300" : "there are more, and 300 is the most: ask for one 구 or 시 of it"] : []),
    ...(["price_change", "price_per_pyeong", "gap", "jeonse_ratio", "fall_from_peak"].includes(a.by) ? ["the prices are 리치고's own estimates, not trades"] : []),
    ...(by.opinion === true ? ["this is a score 리치고 makes by its own formula and not a fact: say so, and set prices, trades and supply beside it"] : []),
    ...(a.by === "unsold" && list.some((r) => WARD.test(String((r as Row).region ?? ""))) ? [WHOLE_CITY] : []),
    ...(a.by === "trades" ? ["the latest contracts are not all reported yet (30 days)"] : []),
  ].join(". ") };
}

/** Sonbal asks the site once in 2 seconds and 20 times a minute, and gives a request up that would stand in line for over half a minute: many in a row are asked one after another, and one given up is asked again. */
async function inTurn(ctx: ConnectorContext, path: string, opts?: { method: "POST"; body: unknown }): Promise<Envelope> {
  for (let i = 0; ; i++) { const e = await (opts === undefined ? ctx.get(ID, path) : ctx.get(ID, path, opts)); if (e.ok || i === 3 || e.cause !== "rate_limited" || !String(e.error).includes("local rate limit")) return e; }
}
interface Region1 { code: string; province: boolean }
const isRegion1 = (x: Region1 | Envelope): x is Region1 => typeof (x as Region1).code === "string" && typeof (x as Region1).province === "boolean";
/** The code of one 시, 군 or 구, or of a whole 시·도, as the site's region pages have it. */
async function regionCode(ctx: ConnectorContext, said: string): Promise<Region1 | Envelope> {
  const at = await placeOf(ctx, said, true); if (!isPlace(at)) return at;
  if (at.codes.length === 1) return at.codes[0]!.startsWith("36") ? { code: "3600000000", province: true } : { code: at.codes[0]!, province: false };
  const first = regionsNamed(said)[0]; // 고양시 has three 구 and is no 시·도, and 광주 is a part of one now.
  if (first === undefined || REGIONS.filter((r) => r.province === first.province).length !== at.codes.length) return bad(`"${said}" has ${at.codes.length} 구 or 시: 리치고 tells of one, or of a whole 시·도.`, regionsNamed(said).slice(0, 8).map((r) => `region: "${r.province} ${r.name}"`));
  return { code: `${at.codes[0]!.slice(0, 2)}00000000`, province: true };
}
const REPORT: Record<string, InputField> = {
  region: { type: "string", required: true, description: "One 구, 시 or 군 (\"서울 강남구\", \"성남시 분당구\") or a whole 시·도 (\"서울\")" },
  months: { type: "integer", default: 0, max: 120, description: "Months of every series to give too, up to 120 (10 years). Left out: the numbers of now and their changes only" },
};
const CHARTS = ["AreaPrice", "GapRate", "Housing", "Unsold", "Population", "Transaction", "OpenGoods", "JobCount", "Salary"] as const;
async function regionReport(given: Args, ctx: ConnectorContext): Promise<Envelope> {
  const v = validateInput(REPORT, given); if (!v.ok) return bad(v.errors.join("; "));
  const a = v.value as { region: string; months: number }, at = await regionCode(ctx, a.region); if (!isRegion1(at)) return at;
  const env = await ctx.get(ID, `/api/data/area-detail/root/${at.code}`); if (!env.ok) return env;
  const root = body(env), info = (k: string): Row => (isRecord(root[k]) ? root[k] as Row : {}), named = info("bjdInfo"), missed: string[] = [];
  const read = async (path: string, what: string, opts?: { method: "POST"; body: unknown }): Promise<unknown> => { const e = await inTurn(ctx, path, opts); if (e.ok) return isRecord(e.data) ? e.data.result : undefined; missed.push(what); return undefined; };
  const charts = new Map<string, Row[]>(), month = (r: Row): string => String(r.date ?? "").slice(0, 7);
  const score = await read(`/api/data/checklist/region/time-series/invest-score/${at.code}`, "invest score"), index = await read("/api/data/analyze/region/priceRate", "price index", { method: "POST", body: { sd: named.sd ?? "", sgg: at.province ? "" : named.sgg ?? "" } });
  for (const t of CHARTS) { const got = await read(`/api/data/area-detail/chart/${t}/None/10/${at.code}`, t); charts.set(t, isRecord(got) ? rows(Object.values(got).find((x) => rows(x).length > 0)) : []); }
  const of = (t: string): Row[] => charts.get(t) ?? [], now = kst(ctx).slice(0, 7), back = (m: string, n: number): string => { const k = Number(m.slice(0, 4)) * 12 + Number(m.slice(5, 7)) - 1 - n; return `${Math.floor(k / 12)}-${String((k % 12) + 1).padStart(2, "0")}`; };
  const last = (l: Row[], k: string): Row | undefined => [...l].reverse().find((r) => num(r[k]) !== null), then = (l: Row[], k: string, m: string): number | null => num(l.find((r) => month(r) === m)?.[k]);
  const change = (x: number | null, y: number | null): number | null => (x === null || y === null || y === 0 ? null : Math.round((x / y - 1) * 10_000) / 100), sum = (l: Row[], k: string, from: string, to: string): number | null => { const got = l.filter((r) => month(r) >= from && month(r) <= to && num(r[k]) !== null); return got.length === 0 ? null : got.reduce((n, r) => n + num(r[k])!, 0); };
  const rank = (i: Row): string | undefined => { const n = num(i.ranking), t = num(i.totalCount); return n === null || t === null || n > t ? undefined : `${n} of ${t}`; };
  const some = (o: Row): Row => Object.fromEntries(Object.entries(o).filter(([, x]) => x !== undefined && x !== null));
  // The index of a 시·도 comes with those of its 구.
  const mine = rows(isRecord(index) ? index.dataList : undefined).filter((r) => isRecord(r.bjdInfo) && r.bjdInfo.bjdCode === at.code).map((r): Row => { const own = isRecord(r.richgo) ? r.richgo : {}, reb = isRecord(r.reb) ? r.reb : {}; return { date: String(r.yyyymm ?? "").replace(".", "-"), sale: own.memeIndex, jeonse: own.jeonseIndex, reb_sale: reb.memeIndex, reb_jeonse: reb.jeonseIndex }; });
  const moved = (k: string): Row | undefined => { const l = last(mine, k); if (l === undefined) return undefined; const m = month(l), x = num(l[k]); return { as_of: m, m1: change(x, then(mine, k, back(m, 1))), m3: change(x, then(mine, k, back(m, 3))), y1: change(x, then(mine, k, back(m, 12))), y3: change(x, then(mine, k, back(m, 36))), y5: change(x, then(mine, k, back(m, 60))) }; };
  const scores = rows(score), s = last(scores, "investScore"), predict = isRecord(info("overviewInfo").predictInfo) ? info("overviewInfo").predictInfo as Row : {};
  const gaps = of("GapRate"), g = last(gaps, "gapRate"), tenYears = gaps.flatMap((r) => num(r.gapRate) ?? []), unsold = of("Unsold"), u = last(unsold, "unsold"), people = of("Population"), p = last(people, "population"), listings = of("OpenGoods"), o = last(listings, "memeOpenGoods"), jobs = of("JobCount"), j = last(jobs, "jobCount"), pay = of("Salary"), w = last(pay, "salary"), deals = of("Transaction"), homes = of("Housing");
  // Contracts are reported within 30 days: this month and the last are not full yet.
  const to = back(now, 2), from = back(to, 2), sales = sum(deals, "memeTransactionVolume", from, to), before = sum(deals, "memeTransactionVolume", back(from, 12), back(to, 12)), lots = num(p?.population);
  const flow = (k: string): Row[] => { const m = info("populationMoveInfos")[k]; return isRecord(m) ? Object.entries(m).slice(0, 5).map(([where, n]) => ({ where, people: n })) : []; };
  const data: Row = {
    region: [named.sd, named.sgg].filter(Boolean).join(" "),
    price: some({ per_pyeong_man_won: num(info("priceInfo").pricePerPyeong), rank: rank(info("priceInfo")), sale_change_percent: moved("sale"), jeonse_change_percent: moved("jeonse"), reb_sale_change_percent: moved("reb_sale"), reb_jeonse_change_percent: moved("reb_jeonse") }),
    invest_score: s === undefined ? null : { points: num(s.investScore), grade: num(s.grade), as_of: month(s), a_year_before: then(scores, "investScore", back(month(s), 12)) },
    forecast_score: forecastOf(predict) === null ? null : some({ points: forecastOf(predict), rank: num(predict.rank) }),
    jeonse_ratio: some({ percent: num(info("jeonseInfo").gapRate), rank: rank(info("jeonseInfo")), monthly_percent: num(g?.gapRate) === null ? null : tenth(num(g?.gapRate)! * 100), average_10_years: tenYears.length < 100 ? null : tenth((tenYears.reduce((n, x) => n + x, 0) / tenYears.length) * 100) }),
    move_in: some({ next_12_months: sum(homes, "housing", back(now, -1), back(now, -12)), last_12_months: sum(homes, "housing", back(now, 11), now), usual_need_a_year: lots === null ? null : Math.round(lots * 0.005) }),
    unsold: u === undefined ? null : { homes: num(u.unsold), as_of: month(u), a_year_before: then(unsold, "unsold", back(month(u), 12)) },
    people: p === undefined ? null : { population: lots, households: num(p.households), as_of: month(p), population_change_percent: change(lots, then(people, "population", back(month(p), 12))), households_change_percent: change(num(p.households), then(people, "households", back(month(p), 12))) },
    trades: { sales, jeonse: sum(deals, "jeonseTransactionVolume", from, to), months: `${from} to ${to}`, sales_change_percent_on_year: change(sales, before) },
    listings: o === undefined ? null : { sale: num(o.memeOpenGoods), jeonse: num(o.jeonseOpenGoods), as_of: month(o), sale_change_percent_3_months: change(num(o.memeOpenGoods), then(listings, "memeOpenGoods", back(month(o), 3))), sale_change_percent_year: change(num(o.memeOpenGoods), then(listings, "memeOpenGoods", back(month(o), 12))) },
    jobs: j === undefined ? null : { count: num(j.jobCount), as_of: month(j), change_percent: change(num(j.jobCount), then(jobs, "jobCount", back(month(j), 12))), average_pay_man_won: num(w?.salary) === null ? null : Math.round(num(w?.salary)! / 10_000), pay_change_percent: w === undefined ? null : change(num(w.salary), then(pay, "salary", back(month(w), 12))) },
    moved_in_from: flow("intoAreaInfos"), moved_out_to: flow("outOfAreaInfos"),
  };
  if (a.months > 0) {
    const all = new Map<string, Row>(), put = (l: Row[], keys: Record<string, string>): void => { for (const r of l) { const m = month(r); if (m < back(now, a.months - 1)) continue; const into = all.get(m) ?? { month: m }; for (const [k, as] of Object.entries(keys)) if (num(r[k]) !== null) into[as] = num(r[k]); all.set(m, into); } };
    put(mine, { sale: "sale_index", jeonse: "jeonse_index" }); put(of("AreaPrice"), { avgMemePricePerPyeong: "sale_per_pyeong", avgJeonsePricePerPyeong: "jeonse_per_pyeong" }); put(gaps, { gapRate: "jeonse_ratio" }); put(scores, { investScore: "invest_score" }); put(homes, { housing: "move_in" }); put(unsold, { unsold: "unsold" }); put(people, { population: "population", households: "households" }); put(deals, { memeTransactionVolume: "sales", jeonseTransactionVolume: "jeonse_deals" }); put(listings, { memeOpenGoods: "sale_listings", jeonseOpenGoods: "jeonse_listings" }); put(jobs, { jobCount: "jobs" }); put(pay, { salary: "pay_won" });
    data.series = [...all.values()].sort((x, y) => String(x.month).localeCompare(String(y.month)));
  }
  return { ...env, params: { region: a.region }, data, note: ["리치고 Pro's 종합분석 of one region, each number with its own month. ranks are among the 시·도, or among the 시·군·구 of the 시·도",
    "price changes are of 리치고's own index; reb_ ones are of 한국부동산원 (kbland_region_price and rone_data have more of the official ones)", "invest_score (투자점수) and forecast_score (예측점수) come from 리치고's own formulas: tell them as its opinion, not as a fact or a promise",
    "move_in counts the homes known today, so the coming year can still grow; usual_need_a_year is 0.5% of the people, a rule of thumb", "the period of moved_in_from and moved_out_to is not told by the site", ...(u !== undefined && WARD.test(String(data.region ?? "")) ? [WHOLE_CITY] : []),
    ...(missed.length > 0 ? [`not read this time: ${missed.join(", ")}`] : []), "all regions side by side: richgosite_ranking (by invest_score, forecast_score and others)"].join(". ") };
}

// The rates are 학교알리미's, of those who finished in the spring; 특목고 here takes in 과학고, 외고·국제고, 예고·체고 and 자사고.
const SCHOOL_BY: Readonly<Record<string, readonly [level: "Middle" | "High", type: string, what: string]>> = {
  special: ["Middle", "MIDDLE_SPECIAL_GRADUATION_RATE", "% of its graduates who went to a 특목고 or 자사고 of any kind"], science: ["Middle", "MIDDLE_SCIENCE_GRADUATION_RATE", "% who went to a 과학고"], foreign: ["Middle", "MIDDLE_FOREIGN_GRADUATION_RATE", "% who went to a 외고 or 국제고"],
  autonomous: ["Middle", "MIDDLE_HIGH_GRADUATION_RATE", "% who went to a 자사고"], arts: ["Middle", "MIDDLE_ART_GRADUATION_RATE", "% who went to an 예고 or 체고"],
  university: ["High", "HIGH_UNIVERSITY_GRADUATION_RATE", "% of its graduates who went straight to a 4-year university (those who try again next year are not in it)"], overseas: ["High", "HIGH_OVERSEA_GRADUATION_RATE", "% who went to a university abroad"],
};
const SCHOOLS: Record<string, InputField> = {
  region: { type: "string", required: true, description: "전국, a 시·도 (\"서울\"), a 구, 시 or 군 (\"강남구\") or a 동 (\"강남구 대치동\")" },
  by: { type: "string", default: "special", enum: Object.keys(SCHOOL_BY), words: { 특목고: "special", 과학고: "science", 영재고: "science", 외고: "foreign", 국제고: "foreign", 자사고: "autonomous", 예고: "arts", 대학: "university", 대학진학률: "university", 유학: "overseas" }, description: "중학교: special (특목고, 자사고 together), science 과학고, foreign 외고·국제고, autonomous 자사고, arts 예고·체고. 고등학교: university (4년제), overseas" },
  size: { type: "integer", default: 30, max: 300, description: "How many" },
};
async function schools(given: Args, ctx: ConnectorContext): Promise<Envelope> {
  const v = validateInput(SCHOOLS, given); if (!v.ok) return bad(v.errors.join("; "));
  const a = v.value as { region: string; by: string; size: number }, [level, type, what] = SCHOOL_BY[a.by]!, inside = await insideOf(ctx, a.region); if (!Array.isArray(inside)) return inside;
  const all: Row[] = []; let env: Envelope = bad("nothing was asked"), more = false, day0: unknown;
  for (const p of inside) for (let offset = 0; offset < a.size; offset += 100) {
    env = await ctx.get(ID, "/api/data/ranking/school", { method: "POST", body: { rankingType: "school", rankingSchoolType: type, schoolType: level, sd: p.sd, sgg: p.sgg, emd: p.emd, offset, limit: Math.min(100, a.size - offset), sort: "DESC" } }); if (!env.ok) return env;
    const b = body(env), got = rows(b.dataList); all.push(...got); day0 = b.basicDate; more = b.isFinal !== true; if (!more || got.length === 0) break;
  }
  const list = all.sort((x, y) => Number(y.value) - Number(x.value)).slice(0, a.size).map((r) => { const at = isRecord(r.bjdInfoDto) ? r.bjdInfoDto : {}; return { school: r.schoolName, where: [at.sd, at.sgg, at.emd].filter(Boolean).join(" "), percent: tenth(num(Number(r.value))) }; });
  return { ...env, params: { region: a.region, by: a.by }, data: { rows: list }, note: [
    list.length === 0 ? `리치고 ranks no such school in ${a.region}` : `${level === "Middle" ? "중학교" : "고등학교"} in ${a.region}, highest first: ${what}; 학교알리미 figures as 리치고 has them, as of ${String(day0 ?? "")}`,
    ...(list.length > 0 && level === "Middle" ? ["a small school or a 국제중 stands high by its kind; which 중학교 a home belongs to is the 교육지원청's to say (kbland_schools for those near)"] : []), ...(more ? [a.size < 300 ? "there are more: size up to 300" : "there are more, and 300 is the most: ask for one 구 or 시 of it"] : []),
  ].join(". ") };
}

export const richgosite: ConnectorModule = {
  tools: {
    auctions: { description: "법원 경매 (court auctions) of a 동, 구 or 시·도: every one with bids to come, by kind, lowest bid and failures (유찰), or what those of the last 12 months sold for (낙찰가, 낙찰가율).", input: AUCTIONS, effect: "read", handler: auctions },
    onbid_public_sales: { description: "공매 (온비드 public sales of property seized for tax) of a 동, 구 or 시·도 with bids to come: lowest bid, percent of 감정가, failures, and every round of one sale. No court auction (경매: richgosite_auctions).", input: ONBID, effect: "read", handler: onbid },
    region_report: { description: "지역 종합분석 of a 시·도, 구, 시 or 군 in one call (리치고 Pro): 평당가 and price index changes, 투자점수, 예측점수, 전세가율, 입주물량, 미분양, 인구·세대, 거래량, 매물, 일자리, 전입·전출, with 10 years of monthly series.", input: REPORT, effect: "read", handler: regionReport },
    fallen: { description: "고점 대비 하락: how far the last sale of each complex is below its peak and since when it was that cheap, in a 구 or 동, or around one complex.", input: FALLEN, effect: "read", handler: fallen },
    asking_moves: { description: "호가 올린 매물, 내린 매물: how many apartment listings of a 구 or 시·도 had their asking price raised or cut in the last month (매수 우위, 집주인 심리).", input: MOOD, effect: "read", handler: askingMoves },
    best_buildings: { description: "로열동, 로열층, 향, 조망: each building of a complex with the way it faces, what is in front, river or park views, roads near, and which are the best.", input: BUILDINGS, effect: "read", handler: buildings },
    ranking: { description: "순위: the regions or apartment complexes of the country, a 시·도 or a 구 by 매물 (and how it grew), trades, price change, 평당가, 전세가율, 갭, fall from the peak, 미분양, 인구, 일자리, 연봉: \"매물 가장 많이 늘어난 구\", \"전세가율 높은 대단지\".", input: RANKED, effect: "read", handler: ranking },
    schools: { description: "학군: the 중학교 of a region by the share of graduates who went to a 특목고, 과학고, 외고 or 자사고, and the 고등학교 by the share who went to a 4-year university (특목고 진학률, 대학 진학률).", input: SCHOOLS, effect: "read", handler: schools },
    new_stations_and_projects: { description: "새로 생기는 지하철역, 교통 호재, 개발 호재 around a complex (\"이 아파트 근처에 지하철 새로 생겨?\"): railways, roads, new towns, 재건축, 재개발 and large buildings planned or under way within 1 km, each with the stage it is at (예비타당성조사, 착공 준비, 공사 중; 조합설립, 사업시행, 관리처분, 철거) and the day of the last step.", input: { complex: COMPLEX }, effect: "read", handler: plans },
    residents: { description: "Who lives in a complex: how their income ranks, their loans (주담대, 전세대출, 신용대출), ages and common jobs (거주민, 주민 소득 수준).", input: { complex: COMPLEX }, effect: "read", handler: residents },
  },
};
