// asil: what 아실 (asil.kr) keeps and Naver and KB do not: the 매물 of each complex on days of the past, the complexes to
// be completed, unsold homes by month, trades below or above the last peak. The site has no public API; these are the
// addresses of its own pages. Its lists carry names and phone numbers of the agents who advertise there: left out here.
import { dayOfMonth } from "../src/connectors/dated.js";
import { validateInput } from "../src/connectors/input.js";
import type { ConnectorContext, ConnectorModule } from "../src/connectors/api.js";
import type { InputField } from "../src/connectors/schema.js";
import type { Envelope } from "../src/core/types.js";
import { mapDistricts } from "../src/connectors/map-spot.js";
import { isRecord } from "../src/core/util.js";
import { newTown, formerlySaid, REGIONS, regionsNamed } from "./datagokr-regions.js";
import { cancelledSales, dealsOf, districtCode, markRights, rightsNote, rightsSold, type Deal } from "./ministry-deals.js";
import { todaysPlace } from "./datagokr-dong.js";
import { byKakao } from "./valuemap.js";

type Row = Record<string, unknown>;
type Args = Record<string, unknown>;
interface Place { code: string; name: string }

const PROVINCES: ReadonlyArray<readonly [string, string, RegExp]> = [
  ["11", "서울", /^서울/], ["41", "경기", /^경기/], ["26", "부산", /^부산/], ["27", "대구", /^대구/], ["28", "인천", /^인천/], ["30", "대전", /^대전/],
  ["31", "울산", /^울산/], ["36", "세종", /^세종/], ["12", "전남광주", /^(?:전남|전라남|전남광주)/], ["51", "강원", /^강원/], ["43", "충북", /^충(?:북|청북)/], ["44", "충남", /^충(?:남|청남)/],
  ["52", "전북", /^전(?:북|라북)/], ["47", "경북", /^경(?:북|상북)/], ["48", "경남", /^경(?:남|상남)/], ["50", "제주", /^제주(?!시)/],
];
/** The site gives at most this many rows of a list, and does not say there are more. */
const MOST = 200;
const SMALL = "아실 lists only complexes with some 20 매물 or more, so one that is missing has few, not none: naverland_listing_stats({complex: <complexNumber>}) has its count of now";
const bad = (error: string, next?: string[]): Envelope => ({ ok: false, cause: "bad_request", error, ...(next ? { next_steps: next } : {}) }) as Envelope;
const count = (x: unknown): number | null => { const n = Number(String(x ?? "").replace(/[^\d.-]/g, "")); return String(x ?? "").trim() === "" || !Number.isFinite(n) ? null : n; };
/** 40.3억, 63억1,000만, 112억5천만, 9,500만 in 만원. */
export function manwon(x: unknown): number | null {
  const s = String(x ?? "").replace(/[\s,원]/g, ""), eok = /^([\d.]+)억/.exec(s), rest = /(?:^|억)([\d.]+)(천)?만?$/.exec(s);
  if (eok === null && (rest === null || !/만$/.test(s))) return /^\d+$/.test(s) ? Number(s) : null;
  return Math.round((eok ? Number(eok[1]) * 10_000 : 0) + (rest ? Number(rest[1]) * (rest[2] ? 1000 : 1) : 0));
}
/** A 월세 is written 3억/4000: the deposit, and the rent in 만원. */
export const rentOf = (x: unknown): Record<string, number | null> => { const [deposit, rent] = String(x ?? "").split("/"); return rent === undefined ? { "price_만원": manwon(deposit) } : { "deposit_만원": manwon(deposit), "rent_만원": manwon(rent) }; };
const kst = (ctx: ConnectorContext, days = 0): string => new Date(ctx.now() + 9 * 3_600_000 + days * 86_400_000).toISOString().slice(0, 10);
const compact = (d: string): string => d.replace(/-/g, "");
const pct = (from: number | null, to: number | null): number | null => (from === null || to === null || from === 0 ? null : Math.round((to / from - 1) * 1000) / 10);
const DAY = /^20\d{2}-\d{2}-\d{2}$/, MONTH = /^20\d{2}-(?:0[1-9]|1[0-2])$/;
/** "26.12" and "09": 2026-12-09. */
const dayOf = (ym: unknown, d: unknown): string | null => { const m = /^(\d{2})\.(\d{1,2})$/.exec(String(ym ?? "")); return m ? `20${m[1]}-${m[2]!.padStart(2, "0")}${/^\d{1,2}$/.test(String(d ?? "")) ? `-${String(d).padStart(2, "0")}` : ""}` : null; };
const monthOf = (s: unknown): string | null => { const m = /(20\d{2})년\s*(\d{1,2})월/.exec(String(s ?? "")); return m ? `${m[1]}-${m[2]!.padStart(2, "0")}` : null; };

async function rowsOf(ctx: ConnectorContext, path: string, params: Record<string, string>): Promise<{ env: Envelope; rows: Row[] }> {
  const env = await ctx.get("asil", path, { params });
  if (!env.ok) return { env, rows: [] };
  if (Array.isArray(env.data)) return { env, rows: env.data.filter(isRecord) };
  return { env: { ...env, ok: false, cause: "upstream_error", error: "아실 answered without a list: the site may have changed, or it is refusing for a while. Naver and KB have the 매물 of now and the trades (naverland_listing_stats, naverland_trades, kbland_trades)." } as Envelope, rows: [] };
}

/** 성수동 is 성수동1가 and 성수동2가; 역삼 the 동, 애월 the 읍. */
const isPlace = (name: string, said: string): boolean => [said, `${said}동`, `${said}읍`, `${said}면`].includes(name) || new RegExp(`^${said.replace(/동$/, "").replace(/[^가-힣0-9]/g, "")}(?:동|로)?\\d+가$`).test(name);
/** The codes a name stands for: 전국 "", a province two digits, a 구 or 시 five (성남시 is three), a 동 ten. */
async function placesNamed(ctx: ConnectorContext, said: string): Promise<Place[] | Envelope> {
  const text = (await todaysPlace(ctx, said)).trim().replace(/\s+/g, " ");
  if (/^(?:전국|전체|)$/.test(text)) return [{ code: "", name: "전국" }];
  if (text === "수도권") return PROVINCES.filter(([c]) => ["11", "28", "41"].includes(c)).map(([code, name]) => ({ code, name }));
  const town = newTown(text);
  if (town !== undefined) { const all: Place[] = []; for (const d of town) { const got = await placesNamed(ctx, d); if (!Array.isArray(got)) return got; all.push(...got); } return all; }
  if (text === "광주시") return bad("광주시 is two places: the 광역시 (now five 구 of 전남광주통합특별시) and the 광주시 in 경기도. Say which.", ['region: "광주"', 'region: "경기도 광주시"']);
  if (/^\d+$/.test(text)) return [2, 5, 10].includes(text.length) ? [{ code: text.replace(/00000$/, "").replace(/^(\d{2})000$/, "$1"), name: text }] : bad(`region ${text}: a code is 2 (시·도), 5 (시군구) or 10 digits (동) of the 법정동코드; a name works too.`);
  const province = PROVINCES.find(([, , re]) => re.test(text) && !/\s/.test(text) && /^(?:[가-힣]{2,4})(?:특별시|광역시|특별자치시|특별자치도|통합특별시|시|도)?$/.test(text) && (text === "대구" || !/[구군동읍면리]$/.test(text)));
  if (province !== undefined) return [{ code: province[0], name: province[1] }];
  const old = formerlySaid(text);
  if (old !== undefined) return bad(old.error, old.now.map((n) => `region: "${n}"`));
  const some = (list: ReturnType<typeof regionsNamed>): Place[] | Envelope => {
    const provinces = new Set(list.map((r) => r.province));
    return provinces.size > 1 ? bad(`${text} is in ${provinces.size} places: ${list.map((r) => `${r.province} ${r.name}`).join(", ")}. Say which.`, list.slice(0, 6).map((r) => `region: "${r.province} ${r.name}"`)) : list.map((r) => ({ code: r.code, name: `${r.province} ${r.name}` }));
  };
  const districts = regionsNamed(text);
  if (districts.length > 0) return some(districts);
  const words = text.split(" "), last = words.at(-1)!, front = words.length > 1 ? regionsNamed(words.slice(0, -1).join(" ")) : [];
  if (front.length > 0 && front.length <= 6) {
    const found: Place[] = [], seen: string[] = [];
    for (const r of front) {
      const { env, rows } = await rowsOf(ctx, "/app/include/searchArea.jsp", { is_all_gu: "true", type: "", area: r.code });
      if (!env.ok) return env;
      seen.push(...rows.map((x) => String(x.dong)));
      found.push(...rows.filter((x) => isPlace(String(x.dong), last)).map((x) => ({ code: String(x.seq), name: `${r.province} ${r.name} ${String(x.dong)}` })));
    }
    if (found.length > 0) return found;
    return bad(`아실 has no ${last} in ${words.slice(0, -1).join(" ")}; it has: ${seen.slice(0, 60).join(", ")}.`);
  }
  // KB's list of averages has every 동 of 서울 with apartments, with its code, in one answer; Kakao Map knows the others.
  const env = await ctx.get("kbland", "/land-price/price/regionPrice", { params: { 법정동코드: "", 레벨: "14", 시세상태구분: "2", 시작위도지점: "33", 시작경도지점: "124", 종료위도지점: "39", 종료경도지점: "132", webCheck: "Y" } });
  const body = env.ok && isRecord(env.data) && isRecord(env.data.dataBody) ? env.data.dataBody.data : undefined;
  // 인천 송도, 부산 명지: a 동 of a whole province, said without its 구.
  const within = new Set(front.map((r) => r.code));
  const hits = (words.length > 1 && within.size === 0) || last.length < 2 ? [] : (Array.isArray(body) ? body.filter(isRecord) : []).map((r) => ({ code: String(r.법정동코드 ?? ""), name: `${String(r.상위레벨지역명 ?? "")} ${String(r.지역명 ?? "")}` }))
    .filter((r) => /^\d{10}$/.test(r.code) && (within.size === 0 || within.has(r.code.slice(0, 5))) && isPlace(r.name.split(" ").at(-1)!, last));
  if (hits.length > 0) return new Set(hits.map((h) => h.code.slice(0, 5))).size === 1 ? hits : bad(`${text} is in ${hits.length} places: ${hits.slice(0, 12).map((h) => h.name).join(", ")}. Say which.`, hits.slice(0, 6).map((h) => `region: "${h.name}"`));
  if (last.length >= 2 && (words.length === 1 || front.length > 0)) for (const query of /[동읍면가]$/.test(last) ? [text] : [`${text}동`, `${text}읍`, `${text}면`]) {
    const codes = [...new Set((await byKakao(ctx, query)).map((x) => String(x.b_code).slice(0, 5)).filter((code) => within.size === 0 || within.has(code)))], found: Place[] = [];
    for (const code of codes.slice(0, 6)) {
      const got = await rowsOf(ctx, "/app/include/searchArea.jsp", { is_all_gu: "true", type: "", area: code }); if (!got.env.ok) return got.env;
      const r = REGIONS.find((x) => x.code === code), front2 = r === undefined ? code : `${r.province} ${r.name}`;
      found.push(...got.rows.filter((x) => isPlace(String(x.dong), last)).map((x) => ({ code: String(x.seq), name: `${front2} ${String(x.dong)}` })));
    }
    if (found.length > 0) return new Set(found.map((x) => x.code.slice(0, 5))).size === 1 ? found : bad(`${text} is in ${found.length} places: ${found.map((x) => x.name).join(", ")}. Say which.`, found.slice(0, 6).map((x) => `region: "${x.name}"`));
  }
  if (!env.ok && words.length === 1) return bad(`${text}: give its 구 or 시 with it, such as "성북구 길음동" (the list of 동 did not come: ${String(env.error).slice(0, 120)}).`);
  const on = await mapDistricts(ctx, text);
  if (on.length > 0) return bad(`"${text}" is no district but a place; Kakao Map has ${on.map((p) => `${p.place} in ${p.district}`).join(", ")}. Ask for the 동 it stands in.`, on.map((p) => `region: "${p.district}"`));
  return bad(`no 시·도, 시군구 or 동 is called ${text}. region goes by name: "전국", "서울", "성남시", "강남구", "성북구 길음동". For a complex give its 동 as region and a part of its name as name.`);
}
const together = (p: Place[]): string => p.map((x) => x.name).join(", ");
const tooMany = (p: Place[]): Envelope | undefined => (p.length > 6 ? bad(`that is ${p.length} districts: ${together(p)}. Ask for them a few at a time, or for the province.`) : undefined);

const REGION: InputField = { type: "string", required: true, description: "By name: \"전국\", \"서울\", \"성남시\", \"강남구\", \"성북구 길음동\"; or the front of the 법정동코드" };
const TRADE_WORDS = { 매매: "sale", 전세: "jeonse", 월세: "monthly", 전체: "all", A1: "sale", B1: "jeonse", B2: "monthly", deal: "sale", rent: "jeonse" };

const LISTING: Record<string, InputField> = {
  region: REGION,
  trade: { type: "string", default: "sale", enum: ["sale", "jeonse", "monthly", "all"], words: TRADE_WORDS, description: "sale 매매, jeonse 전세, monthly 월세, all: the three together, and for a region each of them too (by_trade)" },
  since: { type: "string", description: "The earlier day, YYYY-MM-DD (from 2020 on). Left out: a month before until" },
  until: { type: "string", description: "The later day, YYYY-MM-DD. Left out: yesterday, the newest there is" },
  by: { type: "string", enum: ["area", "complex"], words: { 단지: "complex", 지역: "area", 동: "area", 구: "area" }, description: "area: the 구 of a 시·도, the 동 of a 구 (left out: this). complex: each complex; always so for a 동 or with name" },
  name: { type: "string", description: "Only complexes with this in the name, e.g. 래미안" },
  sort: { type: "string", default: "fallen", enum: ["fallen", "risen", "most"], words: { 감소: "fallen", 감소순: "fallen", 증가: "risen", 증가순: "risen", 매물순: "most" }, description: "fallen: the 매물 fell most first; risen; most: the most 매물 now" },
  size: { type: "integer", default: 40, max: 400, description: "How many rows" },
};
async function listingChange(given: Args, ctx: ConnectorContext): Promise<Envelope> {
  const v = validateInput(LISTING, given); if (!v.ok) return bad(v.errors.join("; "));
  const a = v.value as { region: string; trade: string; since?: string; until?: string; by?: string; name?: string; sort: string; size: number };
  a.since = dayOfMonth(a.since, false); a.until = dayOfMonth(a.until, true);
  for (const k of ["since", "until"] as const) if (a[k] !== undefined && !DAY.test(a[k]!)) return bad(`${k} is a day, YYYY-MM-DD, such as "${kst(ctx, -31)}"; "${a[k]}" is none.`);
  const places = await placesNamed(ctx, a.region); if (!Array.isArray(places)) return places;
  const much = tooMany(places); if (much) return much;
  let until = a.until ?? kst(ctx, -1);
  if (until >= kst(ctx)) return bad(`아실 counts a day when it is over: until is ${kst(ctx, -1)} at the latest.`);
  const before = (d: string): string => { const t = new Date(`${d}T00:00:00Z`), day = t.getUTCDate(); t.setUTCDate(1); t.setUTCMonth(t.getUTCMonth() - 1); t.setUTCDate(Math.min(day, new Date(Date.UTC(t.getUTCFullYear(), t.getUTCMonth() + 1, 0)).getUTCDate())); return t.toISOString().slice(0, 10); };
  if (a.since !== undefined && a.since >= until) return bad(`since (${a.since}) has to be before until (${until}).`);
  const complexes = a.by === "complex" || a.name !== undefined || places.every((p) => p.code.length === 10);
  // The site has 매매 alone, 매매 with 전세, 매매 with 월세 and all; 전세 or 월세 alone come back empty, so they are the difference.
  const split = a.trade === "all" && !complexes && places.length <= 3, asks = a.trade === "sale" ? ["1"] : a.trade === "all" ? (split ? ["123", "12", "1"] : ["123"]) : [a.trade === "jeonse" ? "12" : "13", "1"];
  const read = async (day: string): Promise<{ env: Envelope; lists: Row[][]; cut: boolean }> => {
    const lists: Row[][] = []; let env: Envelope = bad("nothing was asked"), cut = false;
    for (const deal of asks) {
      const all: Row[] = [];
      for (const p of places) {
        const got = await rowsOf(ctx, "/app/data/data_deal_count.jsp", { mode: complexes ? "3" : p.code.length >= 5 ? "2" : "1", area: p.code, today: compact(day), yyyymm: compact(a.since ?? before(day)), deal, order: a.sort === "risen" ? "1" : "2", daily: "true" });
        env = got.env; if (!env.ok) return { env, lists: [], cut };
        if (got.rows.length >= MOST) cut = true;
        all.push(...got.rows);
      }
      lists.push(all);
    }
    return { env, lists, cut };
  };
  let got = await read(until);
  if (got.env.ok && got.lists[0]!.length === 0 && a.until === undefined) { until = kst(ctx, -2); got = await read(until); }
  if (!got.env.ok) return got.env;
  const since = a.since ?? before(until), key = (r: Row): string => (complexes ? String(r.apt) : String(r.area));
  const less = new Map((split ? [] : got.lists[1] ?? []).map((r) => [key(r), r]));
  // A complex with fewer than some twenty 매물 is in no list: not in that of 매매, its 매매 are unknown, not none, and the difference would call them all 전세.
  const untold: string[] = [];
  const every = got.lists[0]!.flatMap((r) => {
    const minus = less.get(key(r)); if (asks.length === 2 && minus === undefined && complexes) { untold.push(`${String(r.aptname).trim()} (매매 and ${a.trade === "jeonse" ? "전세" : "월세"} together ${count(r.total) ?? 0})`); return []; }
    const now = (count(r.total) ?? 0) - (count(minus?.total) ?? 0), then = (count(r.value) ?? 0) - (count(minus?.value) ?? 0);
    return [{ name: String(complexes ? r.aptname : r.areaname).trim(), ...(complexes ? { area: String(r.areaname).trim(), naver_complex: count(r.naverapt) } : { code: String(r.area) }), before: then, now, change: now - then, change_percent: pct(then, now) }];
  });
  const plain = (s: string): string => s.replace(/[\s()·-]/g, ""), named = a.name === undefined ? every : every.filter((r) => plain(r.name).includes(plain(a.name!)));
  if (named.length === 0) return { ...got.env, data: { total: 0, rows: [] }, note: [every.length === 0 ? `아실 has no counts for ${together(places)} on ${until} against ${since}` : `no complex with "${a.name}" in the name among the ${every.length} of ${together(places)}: ${every.slice(0, 40).map((r) => r.name).join(", ")}`, ...(untold.length > 0 ? [`their own count is not known for ${untold.slice(0, 12).join(", ")}`] : []), ...(complexes ? [SMALL] : [])].join("; ") };
  named.sort((x, y) => (a.sort === "most" ? y.now - x.now : a.sort === "risen" ? (y.change_percent ?? -1e9) - (x.change_percent ?? -1e9) : (x.change_percent ?? 1e9) - (y.change_percent ?? 1e9)));
  const sum = (k: "before" | "now"): number => named.reduce((n, r) => n + r[k], 0);
  // All three come as sums of the kinds: 전세 is 매매 with 전세 less 매매, 월세 is all less those.
  const part = (more: number, fewer?: number): Row => { const of = (k: string): number => [more, ...(fewer !== undefined ? [fewer] : [])].reduce((n, i, j) => n + (j === 0 ? 1 : -1) * got.lists[i]!.reduce((t, r) => t + (count(r[k]) ?? 0), 0), 0), then = of("value"), now = of("total"); return { before: then, now, change: now - then, change_percent: pct(then, now) }; };
  const kinds = split && got.lists.length === 3 && a.name === undefined && !got.cut ? { by_trade: { 매매: part(2), 전세: part(1, 2), 월세: part(0, 1) } } : {};
  const kind = { sale: "매매", jeonse: "전세", monthly: "월세", all: "매매, 전세 and 월세 together" }[a.trade]!;
  return { ...got.env, data: { total: named.length, before: sum("before"), now: sum("now"), change_percent: pct(sum("before"), sum("now")), ...kinds, rows: named.slice(0, a.size) },
    note: [`${kind} 매물 on ${since} (before) and ${until} (now), ${complexes ? "each complex" : "each area"} of ${together(places)}${a.name !== undefined ? ` with "${a.name}"` : ""}`, ...(got.cut ? [`NOT all: 아실 gives the first ${MOST} by the change of ${asks[0] === "1" ? "매매" : "the kinds asked"}, so the sums are of these only; ask for a smaller region`] : []), ...(named.length > a.size ? [`${a.size} of ${named.length} rows (size)`] : []), "아실 counts the 매물 as Naver lists them: the posts of several agents for one 매물 are ONE (엘시티: 906 posts, 187 매물), so do not say that each agent is counted; a home that agents wrote differently can still stand twice", ...(untold.length > 0 ? [`left out, as their own count is not known: ${untold.slice(0, 12).join(", ")}${untold.length > 12 ? ` and ${untold.length - 12} more` : ""}`] : []), ...(complexes ? [SMALL, "naver_complex is the complexNumber of the naverland tools"] : [])].join("; ") };
}

const DROPS: Record<string, InputField> = {
  region: REGION,
  trade: { type: "string", default: "sale", enum: ["sale", "jeonse"], words: { 매매: "sale", 전세: "jeonse", A1: "sale", B1: "jeonse" }, description: "sale 매매, jeonse 전세" },
  days: { type: "integer", default: 30, enum: [7, 14, 21, 30, 60], description: "Trades of the last so many days" },
  households_min: { type: "integer", description: "세대수 at least" },
  area: { type: "integer", description: "Exclusive ㎡: 59, 74 or 84; or give pyeong" },
  pyeong: { type: "integer", description: "공급 평 of the home, e.g. 34" },
  size: { type: "integer", default: 30, max: 300, description: "How many" },
};
const pyeongCode = (n: number, top: string): string => (n > 60 ? top : String(Math.max(10, Math.ceil(n / 5) * 5)));
type Gap = { region: string; trade: string; days: number; households_min?: number; area?: number; pyeong?: number; size: number };
/** order 1 is the largest fall first; 2 the record highs first. The site cuts 세대수 at steps of its own, so the rest is done here. */
const gapParams = (a: Gap, code: string, order: "1" | "2", start: number): Record<string, string> => ({ period: String(a.days), area: code, dealmode: a.trade === "sale" ? "1" : "2", start: String(start), count: "300", order,
  household: String([5000, 3000, 1000, 500, 300, 200, 100].find((n) => n <= (a.households_min ?? 0)) ?? ""), maxV: "", py: a.area !== undefined ? String(a.area) : a.pyeong !== undefined ? pyeongCode(a.pyeong, "61") : "", direct: "1" });
/** Months of peaks looked up for one answer, those of each 구 counted by themselves. */
const PEAK_MONTHS = 24;
/**
 * What the peak of a fall really is, where it is not what it seems: the largest falls of 유성구 on 2026-12-31 were measured from a 137㎡ home
 * (for one of 120㎡) and from a contract cancelled in 2022, that of 홍천군's 웰라움 from a 분양권. Undefined for a row in order or not looked up.
 */
async function peaksHeld(ctx: ConnectorContext, codes: readonly string[], rows: readonly Row[]): Promise<{ checked: number; said: Array<string | undefined> }> {
  const said: Array<string | undefined> = rows.map(() => undefined), months = new Set<string>(), asked: number[] = [];
  for (const [i, r] of rows.entries()) { const m = String(r.peak_date).slice(0, 7), list = `${codes[i]!} ${m}`; if (!/^\d{5}$/.test(codes[i]!) || m < "2020-02" || (!months.has(list) && months.size >= PEAK_MONTHS)) continue; months.add(list); asked.push(i); }
  const sale = (i: number, m2: number | null) => ({ kind: "apt" as const, code: codes[i]!, date: String(rows[i]!.peak_date), won: Number(rows[i]!["peak_만원"]), m2 }), own = await cancelledSales(ctx, asked.map((i) => sale(i, Number(rows[i]!["전용_㎡"]))));
  if (!own.checked) return { checked: 0, said };
  const lost = asked.filter((i, k) => { if (own.days[k] !== undefined) said[i] = `cancelled (해제) ${own.days[k]!}`; return own.facts[k] === undefined; });
  if (lost.length > 0) {
    const any = await cancelledSales(ctx, lost.map((i) => sale(i, null))), rights: Deal[] = [];
    for (const code of new Set(lost.map((i) => codes[i]!))) rights.push(...(await dealsOf(ctx, "right", code, [...new Set(lost.filter((i) => codes[i] === code).map((i) => String(rows[i]!.peak_date).slice(0, 7).replace("-", "")))]) ?? []));
    for (const [k, i] of lost.entries()) { const m2 = any.facts[k]?.m2; if (m2 !== undefined && any.days[k] === undefined && Math.abs(m2 - Number(rows[i]!["전용_㎡"])) <= 3) continue; said[i] = m2 !== undefined ? `of another size: ${m2}㎡${any.days[k] !== undefined ? ", and cancelled" : ""}` : rights.some((d) => d.date === rows[i]!.peak_date && d.won === rows[i]!["peak_만원"]) ? "a 분양권, not a finished home" : "not among the ministry's contracts"; }
  }
  return { checked: asked.length, said };
}
/** This list has nothing under a 읍 or 면 (탕정면, 물금읍): it is asked for the 시 or 군, whose rows name the 리. */
const gapPlace = (code: string): { ask: string; here: (r: Row) => boolean } => { const rural = /^\d{5}[2-9]\d{4}$/.test(code); return { ask: rural ? code.slice(0, 5) : code, here: (r) => !rural || String(r.dong ?? "").startsWith(code.slice(0, 8)) }; };
async function belowPeak(given: Args, ctx: ConnectorContext): Promise<Envelope> {
  const v = validateInput(DROPS, given); if (!v.ok) return bad(v.errors.join("; "));
  const a = v.value as { region: string; trade: string; days: number; households_min?: number; area?: number; pyeong?: number; size: number };
  if (a.area !== undefined && ![59, 74, 84].includes(a.area)) return bad(`area is 59, 74 or 84 (exclusive ㎡) here; for another size give pyeong, e.g. pyeong: ${Math.round(a.area / 2.5)}.`);
  const places = await placesNamed(ctx, a.region); if (!Array.isArray(places)) return places;
  const much = tooMany(places); if (much) return much;
  const all: Row[] = [];
  let env: Envelope = bad("nothing was asked"), cut = false;
  for (const p of places) {
    const at = gapPlace(p.code), got = await rowsOf(ctx, "/app/data/area_pricegap.jsp", gapParams(a, at.ask, "1", 0));
    env = got.env; if (!env.ok) return env;
    if (got.rows.length >= 300) cut = true;
    all.push(...got.rows.filter(at.here));
  }
  const rows = all.filter((r) => (count(r.household) ?? 0) >= (a.households_min ?? 0)).flatMap((r) => {
    const price = manwon(r.money), peak = manwon(r.maxV); if (price === null || peak === null) return [];
    return [{ name: r.aptname, area: r.dongname, households: count(r.household), "전용_㎡": count(r.m2), date: dayOf(r.ym, r.day), floor: count(r.floor), "price_만원": price, "peak_만원": peak, peak_date: dayOf(r.max_ym, r.max_day), "below_만원": peak - price, below_percent: pct(peak, price), code: districtCode(String(r.dong ?? "")) }];
  }).filter((r) => r["below_만원"] > 0).sort((x, y) => y["below_만원"] - x["below_만원"]);   // the record highs are in the same list
  const top = rows.slice(0, a.size), shown: Row[] = top.map(({ code: _code, ...r }) => r), marks = a.trade === "sale" ? await markRights(ctx, shown, "name", "area", places.map((p) => districtCode(p.code))) : [];
  const held = a.trade === "sale" && ctx.usable("datagokr") ? await peaksHeld(ctx, top.map((r) => r.code), shown) : undefined;
  if (held !== undefined) shown.forEach((r, i) => { if (held.said[i] !== undefined) r.peak_is = held.said[i]; });
  if (a.trade === "sale" && shown.length > 0) marks.push(held === undefined || held.checked === 0 ? "the peaks are 아실's own, not held against the ministry: some are of a contract cancelled later or of a larger home" : `${held.said.some((x) => x !== undefined) ? "peak_is: that peak is NO real one for this home (cancelled later, of another size, or a 분양권), so its fall is not true: leave the row out, or find the real peak with naverland_trades" : "the peaks stand at the ministry too"}${held.checked < shown.length ? `; only the peaks of ${held.checked} of ${shown.length} rows were held against the ministry` : ""}`);
  return { ...env, data: { total: rows.length, rows: shown }, note: [`${a.trade === "sale" ? "매매" : "전세"} trades of the last ${a.days} days below the highest price ever of the same size in the complex, ${together(places)}, the largest fall in 만원 first; direct deals (직거래) left out`, ...(cut ? ["NOT all: 아실 gave the first 300 (of the whole 시 or 군 for a 읍 or 면); fewer days or households_min 300 gives the rest"] : []), ...(rows.length > a.size ? [`${a.size} of ${rows.length} (size)`] : []), ...(a.trade === "jeonse" ? ["a 전세 far below its peak is often a renewed contract or one between relatives, not the market"] : ["a price far below the others of the complex can be a deal between relatives: compare with naverland_trades or kbland_trades"]), ...marks].join("; ") };
}

const HIGHS: Record<string, InputField> = {
  ...DROPS,
  sort: { type: "string", default: "newest", enum: ["newest", "price", "over"], words: { 최신순: "newest", 가격순: "price", 상승순: "over" }, description: "newest contract, highest price, or furthest above the record before" },
};
/** How far back, and for how many 시군구, the ministry is asked whether a trade was a record. */
const CHECKED_MONTHS = 13, CHECKED_PLACES = 5;
/** 2026-11-05 to 2026-12-30: 202611, 202612. */
const monthsBetween = (from: string, to: string): string[] => { const l: string[] = []; for (let y = Number(from.slice(0, 4)), m = Number(from.slice(5, 7)); l.length < 200 && `${y}-${String(m).padStart(2, "0")}` <= to.slice(0, 7); m === 12 ? (y++, m = 1) : m++) l.push(`${y}${String(m).padStart(2, "0")}`); return l; };
/** At most so many pages of 300 for one place: a province has about one. */
const HIGH_PAGES = 5;
async function newHighs(given: Args, ctx: ConnectorContext): Promise<Envelope> {
  const v = validateInput(HIGHS, given); if (!v.ok) return bad(v.errors.join("; "));
  const a = v.value as Gap & { sort: string };
  if (a.area !== undefined && ![59, 74, 84].includes(a.area)) return bad(`area is 59, 74 or 84 (exclusive ㎡) here; for another size give pyeong, e.g. pyeong: ${Math.round(a.area / 2.5)}.`);
  const places = await placesNamed(ctx, a.region); if (!Array.isArray(places)) return places;
  const much = tooMany(places); if (much) return much;
  let env: Envelope = bad("nothing was asked"), cut = false, equal = 0;
  const highs: Row[] = [], best = new Map<string, { price: number; row: Row }>();
  for (const p of places) {
    const at = gapPlace(p.code);
    for (let page = 0; ; page++) {
      if (page === HIGH_PAGES) { cut = true; break; }
      const got = await rowsOf(ctx, "/app/data/area_pricegap.jsp", gapParams(a, at.ask, "2", page * 300));
      env = got.env; if (!env.ok) return env;
      let fell = false;
      for (const r of got.rows) { const price = manwon(r.money), peak = manwon(r.maxV); if (price === null || peak === null) continue; if (price < peak) fell = true; else if (at.here(r) && (count(r.household) ?? 0) >= (a.households_min ?? 0)) highs.push(r); }
      if (fell || got.rows.length < 300) break;
    }
  }
  for (const r of highs) {
    const price = manwon(r.money)!, peak = manwon(r.maxV)!;
    // The record is this trade itself once 아실 has counted it in; before that it is still the old one.
    const itself = price === peak && r.max_ym === r.ym && r.max_day === r.day;
    if (price === peak && !itself) { equal++; continue; }
    const key = `${String(r.apt)}|${String(r.m2)}`; if ((best.get(key)?.price ?? 0) >= price) continue;
    best.set(key, { price, row: { name: r.aptname, area: r.dongname, households: count(r.household), "전용_㎡": count(r.m2), date: dayOf(r.ym, r.day), floor: count(r.floor), "price_만원": price, "before_만원": itself ? null : peak, before_date: itself ? null : dayOf(r.max_ym, r.max_day), "over_만원": itself ? null : price - peak, over_percent: itself ? null : pct(peak, price) } });
  }
  // 아실 learns of a record late: on 2026-12-30 인창1단지주공 was told as a 신고가 at 5억 7,000만 a month after 5억 7,400만, and 6 of 42 in 구리시 only equalled an older one. A year of the ministry's contracts tells.
  const codes = [...new Set(places.map((p) => districtCode(p.code)))], known: Deal[] = []; let held = best.size > 0 && codes.length <= CHECKED_PLACES && codes.every((c) => /^\d{5}$/.test(c));
  if (held) {
    const now = kst(ctx), months = Array.from({ length: CHECKED_MONTHS }, (_, i) => { const d = new Date(Date.UTC(Number(now.slice(0, 4)), Number(now.slice(5, 7)) - 1 - i, 1)); return `${d.getUTCFullYear()}${String(d.getUTCMonth() + 1).padStart(2, "0")}`; });
    for (const c of codes) { const got = await dealsOf(ctx, a.trade === "sale" ? "sale" : "rent", c, months); if (got === undefined) { held = false; break; } known.push(...got.filter((d) => d.rent === 0)); }
  }
  const none: Row[] = []; let types = false;
  if (held) for (const [key, { price, row }] of best) {
    const it = known.find((d) => d.date === row.date && d.won === price && d.floor === row.floor && Math.abs(d.m2 - Number(row["전용_㎡"])) < 1); if (it === undefined) continue;
    const before = known.filter((d) => d.name === it.name && d.dong === it.dong && Math.abs(d.m2 - it.m2) < 0.05 && d.date < it.date).sort((x, y) => y.won - x.won)[0], was = row["before_만원"];
    if (before !== undefined && before.won < price && typeof was === "number" && before.won > was) Object.assign(row, { "before_만원": before.won, before_date: before.date, "over_만원": price - before.won, over_percent: pct(before.won, price) });
    if (before !== undefined && before.won >= price) { best.delete(key); none.push({ name: row.name, area: row.area, "전용_㎡": row["전용_㎡"], date: row.date, "price_만원": price, "earlier_만원": before.won, earlier_date: before.date }); continue; }
    // 7 of 12 in 부천 had no price before (2026-12-31): the year's dearest is known here all the same.
    if (before !== undefined && before.won < price && was === null) Object.assign(row, { "highest_of_13_months_만원": before.won, highest_of_13_months_date: before.date });
    // 아실 keeps a record for each type: the 84.64㎡ of 동탄역푸르지오 "broke" one while its 84.93㎡ had gone for nearly as much the month before.
    const other = known.filter((d) => d.name === it.name && d.dong === it.dong && Math.floor(d.m2) === Math.floor(it.m2) && Math.abs(d.m2 - it.m2) >= 0.05 && d.date < it.date && d.direct !== true).sort((x, y) => y.won - x.won)[0];
    if (other !== undefined && other.won > Number(row["before_만원"] ?? 0)) { types = true; Object.assign(row, { "other_type_만원": other.won, other_type_date: other.date, "over_other_type_만원": price - other.won }); }
  }
  const over = (r: Row): number => Number(r["over_만원"] ?? -1), rows = [...best.values()].map((b) => b.row).sort((x, y) => (a.sort === "price" ? Number(y["price_만원"]) - Number(x["price_만원"]) : a.sort === "over" ? over(y) - over(x) : String(y.date).localeCompare(String(x.date))));
  const shown = rows.slice(0, a.size), marks = a.trade === "sale" ? await markRights(ctx, shown, "name", "area", places.map((p) => districtCode(p.code))) : [];
  return { ...env, data: { total: rows.length, rows: shown, ...(none.length > 0 ? { no_records: none } : {}) }, note: [`신고가: ${a.trade === "sale" ? "매매" : "전세"} trades of the last ${a.days} days above every trade before of the same size in the complex, ${together(places)}, one row for each size; direct deals (직거래) left out; trades of the last 30 days are still being reported`,
    ...(rows.some((r) => r["before_만원"] === null) ? ["before null: 아실 already counts this trade as the record and does not tell the one before, it can be the first trade of that size ever, and it can only equal an older one: naverland_trades or kbland_trades has the earlier ones"] : []),
    ...(rows.some((r) => r["highest_of_13_months_만원"] !== undefined) ? [`highest_of_13_months: the dearest sale before this one in the ministry's contracts of ${CHECKED_MONTHS} months, not the old record, which can be older and higher than it`] : []),
    held ? `held against the ministry's contracts of ${CHECKED_MONTHS} months${none.length > 0 ? `: ${none.length} that 아실 calls 신고가 are not above an earlier trade and stand in no_records` : ", and none of these had a trade as dear in that time"}` : "not held against the ministry's contracts: 아실 learns of a record late, so a dearer trade of the last months can be missing (datagokr_apt_trades)",
    ...(types && shown.some((r) => r["other_type_만원"] !== undefined) ? ["other_type: a home of the same ㎡ but another type in that complex had already gone for so much in these months, so the rise to tell is over_other_type; at 0 or below it is NO new high of that size: leave it out"] : []),
    ...(equal > 0 ? [`${equal} more only equal the old record`] : []), ...(cut ? ["NOT all: only the first 1,500 were read; ask for a smaller region, days or households_min"] : []), ...(rows.length > a.size ? [`${a.size} of ${rows.length} (size)`] : []), ...marks].join("; ") };
}

const MOVES: Record<string, InputField> = {
  region: REGION,
  trade: { type: "string", default: "sale", enum: ["sale", "jeonse"], words: { 매매: "sale", 전세: "jeonse", A1: "sale", B1: "jeonse" }, description: "sale 매매, jeonse 전세" },
  by: { type: "string", default: "risen", enum: ["risen", "fallen"], words: { 상승: "risen", 하락: "fallen" }, description: "risen: the largest rise first; fallen" },
  span: { type: "string", default: "month", enum: ["month", "week"], words: { 월: "month", 주: "week" }, description: "The last 30 days against the 30 before, or the last 7 against the 7 before" },
  size: { type: "integer", default: 30, max: 200, description: "How many" },
};
/** The most rows of one list. */
const MOVES_MOST = 100;
async function priceMoves(given: Args, ctx: ConnectorContext): Promise<Envelope> {
  const v = validateInput(MOVES, given); if (!v.ok) return bad(v.errors.join("; "));
  const a = v.value as { region: string; trade: string; by: string; span: string; size: number };
  const places = await placesNamed(ctx, a.region); if (!Array.isArray(places)) return places;
  const much = tooMany(places); if (much) return much;
  const found = new Map<string, Row>(); let env: Envelope = bad("nothing was asked"), cut = false;
  for (const p of places) {
    // Under a 읍 or 면 the site lists only what it keeps by no 리: 0 of the 16 in 정관읍, 4 of the 20 in 다사읍. The list of the 시 or 군 has the others.
    const at = gapPlace(p.code);
    for (const area of new Set([p.code, at.ask])) {
      const got = await rowsOf(ctx, "/app/data/data_ranking_highest.jsp", { date: compact(kst(ctx, -1)), area, type: a.span === "month" ? "2" : "1", deal: a.trade === "sale" ? "M" : "J", order: a.by === "risen" ? "1" : "2" });
      env = got.env; if (!env.ok) return env;
      if (got.rows.length >= MOVES_MOST) cut = true;
      for (const r of got.rows) if (area === p.code || at.here({ dong: r.dongcode })) found.set([r.apt, r.py, r.money1, r.money2].join("|"), r);
    }
  }
  const all = [...found.values()];
  const rows = all.flatMap((r) => {
    const from = manwon(r.money1), to = manwon(r.money2); if (from === null || to === null) return [];
    return [{ name: r.aptname, area: r.addr, 평: count(r.py), "공급_㎡": count(r.m2_supply), "before_만원": from, "now_만원": to, "change_만원": to - from, change_percent: pct(from, to) }];
  }).sort((x, y) => (a.by === "risen" ? y["change_만원"] - x["change_만원"] : x["change_만원"] - y["change_만원"]));
  const shown: Row[] = rows.slice(0, a.size), marks = a.trade === "sale" ? await markRights(ctx, shown, "name", "area", places.map((p) => districtCode(p.code))) : [];
  return { ...env, data: { total: rows.length, rows: shown }, note: `the highest ${a.trade === "sale" ? "매매" : "전세"} price of the last ${a.span === "month" ? "30 days (now) and of the 30 days" : "7 days (now) and of the 7 days"} before (before), by complex and size, ${together(places)}: two single trades, whose floor and state differ; only complexes with a trade in both${cut ? "; NOT all: 아실 gives the first 100 of a region, so ask for a smaller one" : ""}${rows.length > a.size ? `; ${a.size} of ${rows.length} (size)` : ""}${marks.map((m) => `; ${m}`).join("")}` };
}

const MOVEIN: Record<string, InputField> = {
  region: { ...REGION, description: "By name: \"서울\", \"경기\", \"하남시\", \"강남구\" (전국 only with each: month or year)" },
  from: { type: "string", description: "YYYY-MM. Left out: this month" },
  to: { type: "string", description: "YYYY-MM. Left out: four years on" },
  each: { type: "string", default: "complex", enum: ["complex", "month", "year"], words: { 단지: "complex", 월: "month", 연: "year", 년: "year" }, description: "complex: the complexes with month and 세대수; month or year: the sum of 세대수, also of past years" },
  size: { type: "integer", default: 100, max: 500, description: "How many" },
};
/** The chart's data is a script: chartData[0] = {"Date":"2024/1",V1:"8659"}. */
const chartOf = (s: unknown): Array<{ date: string; value: number }> => [...String(s ?? "").matchAll(/"Date":"(\d{4})(?:\/(\d{1,2}))?",\s*V1:"([\d,]+)"/g)].map((m) => ({ date: m[2] ? `${m[1]}-${m[2].padStart(2, "0")}` : m[1]!, value: Number(m[3]!.replace(/,/g, "")) }));
/**
 * The completions at 호갱노노, which has many that 아실 has not: 아실 gave 4,165 households for 서울 in 2026 where this has 24,111
 * (디에이치방배, 반포래미안트리니원 and 잠실르엘 were missing), and 12 of the 20 complexes of 평택 for 2027 and 2028. Its list begins in the
 * middle of 2023. One answer names twenty at most, whichever were entered first and not the earliest, with the sum of all: a span
 * whose twenty do not make up that sum is read again in shorter ones.
 */
const HOGANG_FROM = "2023-07", HOGANG_CALLS = 20, HOGANG_MS = 34_000;   // an answer is waited for 50 s, and beside other calls to the site 경기 and 서울 took longer
interface Home { id: string; name: string; code: string; movein: string; households: number }
const lastDay = (month: string): string => new Date(Date.UTC(Number(month.slice(0, 4)), Number(month.slice(5, 7)), 0)).toISOString().slice(0, 10);
async function completions(ctx: ConnectorContext, code: string, from: string, to: string): Promise<{ total: number; homes: Home[] } | undefined> {
  const long = code === "36" ? "3611000000" : code.padEnd(10, "0");
  const env = await ctx.get("hogangnono", `/api/v2/supplies/${long}`, { params: { from, to } }).catch(() => undefined);
  const d = env?.ok && isRecord(env.data) && isRecord(env.data.data) ? env.data.data : undefined; if (d === undefined || !Array.isArray(d.aptList)) return undefined;
  const homes = d.aptList.filter(isRecord).map((r) => ({ id: String(r.hash ?? r.id), name: String(r.name ?? r.displayName), code: String(r.regionCode ?? ""), movein: new Date(Date.parse(String(r.startDate)) + 9 * 3_600_000).toISOString().slice(0, 10), households: Number(r.totalHousehold) || 0 }));
  return { total: Number(isRecord(d.regionSupply) ? d.regionSupply.offerHouseholdTotal : 0) || 0, homes };
}
const dayAfter = (day: string, days: number): string => new Date(Date.parse(day) + days * 86_400_000).toISOString().slice(0, 10);
/** All of them, and the first day not read whole where the calls did not suffice. Undefined when the site did not answer. */
async function completed(ctx: ConnectorContext, places: readonly Place[], from: string, to: string): Promise<{ homes: Home[]; until?: string } | undefined> {
  const found = new Map<string, Home>(), began = ctx.now(); let calls = 0, until: string | undefined;
  for (const p of places) {
    const spans: Array<[string, string]> = [[`${from < HOGANG_FROM ? HOGANG_FROM : from}-01`, lastDay(to)]];
    while (spans.length > 0) {
      const [first, last] = spans.shift()!;
      if (calls >= HOGANG_CALLS || ctx.now() - began > HOGANG_MS) { until = until === undefined || first < until ? first : until; break; }
      calls++; const got = await completions(ctx, p.code, first, last); if (got === undefined) return undefined;
      for (const h of got.homes) found.set(h.id, h);
      const sum = got.homes.reduce((n, h) => n + h.households, 0), days = Math.round((Date.parse(last) - Date.parse(first)) / 86_400_000) + 1;
      if (sum >= got.total || days < 2) continue;
      const parts = Math.min(days, HOGANG_CALLS, Math.max(2, Math.ceil((got.total / Math.max(sum, 1)) * 1.3))), step = Math.ceil(days / parts), cut: Array<[string, string]> = [];
      for (let d = first; d <= last; d = dayAfter(d, step)) cut.push([d, dayAfter(d, step - 1) < last ? dayAfter(d, step - 1) : last]);
      spans.unshift(...cut);
    }
  }
  return { homes: [...found.values()].sort((x, y) => x.movein.localeCompare(y.movein)), ...(until !== undefined ? { until } : {}) };
}
/** The 분양권 at KB with their month of completion that 아실 has not: of 부산 in 2027 it lacked four, one of 821 households. Undefined when KB did not answer. */
async function alsoAtKb(ctx: ConnectorContext, places: readonly Place[], rows: ReadonlyArray<{ name: unknown; movein: string | null; households: number | null }>, from: string, to: string): Promise<Array<{ name: string; near: string; movein: string; households?: number; at_edge?: boolean }> | undefined> {
  // 수원시 comes as its four 구, and KB takes it whole.
  const cities = oneEach(places.map(cityOf)), asked = places.length > 1 && cities.length === 1 ? cities : places;
  if (asked.length > 2) return undefined;
  const plain = (s: unknown): string => String(s).replace(/\(.*?\)|\s/g, ""), index = (m: string): number => Number(m.slice(0, 4)) * 12 + Number(m.slice(5, 7)), out = [];
  for (const p of asked) {
    const env = await ctx.use("kbland_area_complexes", { region: p.name, kinds: ["분양권"], size: 300 }).catch(() => undefined);
    if (env === undefined || !env.ok || !isRecord(env.data) || !Array.isArray(env.data.rows)) return undefined;
    for (const r of env.data.rows.filter(isRecord)) {
      const movein = String(r["준공"] ?? ""), households = Number(r["세대수"]) || undefined;
      if (!MONTH.test(movein) || movein < from || movein > to) continue;
      const same = rows.some((x) => plain(x.name).includes(plain(r["단지명"])) || plain(r["단지명"]).includes(plain(x.name)) || (households !== undefined && Math.abs((x.households ?? 0) - households) <= 3 && Math.abs(index(String(x.movein)) - index(movein)) <= 6));
      if (!same) out.push({ name: String(r["단지명"]), near: String(r["가까운_동"] ?? p.name), movein, ...(households !== undefined ? { households } : {}), ...(r["시_경계"] === true ? { at_edge: true } : {}) });
    }
  }
  return out.sort((x, y) => x.movein.localeCompare(y.movein));
}
async function movein(given: Args, ctx: ConnectorContext): Promise<Envelope> {
  const v = validateInput(MOVEIN, given); if (!v.ok) return bad(v.errors.join("; "));
  const a = v.value as { region: string; from?: string; to?: string; each: string; size: number };
  const from = (a.from ?? kst(ctx).slice(0, 7)).slice(0, 7), to = (a.to ?? `${Number(kst(ctx).slice(0, 4)) + 4}-12`).slice(0, 7);
  for (const [k, m] of [["from", from], ["to", to]] as const) if (!MONTH.test(m)) return bad(`${k} is a month, YYYY-MM.`);
  if (from > to) return bad(`from (${from}) is after to (${to}).`);
  const places = await placesNamed(ctx, a.region); if (!Array.isArray(places)) return places;
  const much = tooMany(places); if (much) return much;
  const span = { sY: from.slice(0, 4), sM: String(Number(from.slice(5))), eY: to.slice(0, 4), eM: String(Number(to.slice(5))) };
  if (a.each !== "complex") {
    const sums = new Map<string, number>(); let env: Envelope = bad("nothing was asked");
    for (const p of places) {
      env = await ctx.get("asil", "/app/data/data_household.jsp", { params: { area: p.code, mode: a.each === "month" ? "1" : "2", ...span } });
      if (!env.ok) return env;
      if (!/chartData/.test(String(env.data))) return { ...env, ok: false, cause: "upstream_error", error: "아실 answered without its chart: the site may have changed." } as Envelope;
      for (const x of chartOf(env.data)) sums.set(x.date, (sums.get(x.date) ?? 0) + x.value);
    }
    // Neither site has every complex, so the larger count of the two is the nearer one.
    const other = new Map<string, number>(); let whole = places[0]!.code !== "", until: string | undefined;
    if (whole && to >= HOGANG_FROM) {
      if (a.each === "year") {
        for (const year of [...sums.keys()].filter((y) => y >= HOGANG_FROM.slice(0, 4))) for (const p of places) {
          const first = `${year}-01` < from ? from : `${year}-01`, last = `${year}-12` > to ? to : `${year}-12`, got = await completions(ctx, p.code, `${first}-01`, lastDay(last));
          if (got === undefined) { whole = false; break; } other.set(year, (other.get(year) ?? 0) + got.total);
        }
      } else { const got = await completed(ctx, places, from, to); if (got === undefined) whole = false; else { until = got.until; for (const h of got.homes) { const m = h.movein.slice(0, 7); if (until === undefined || m < until.slice(0, 7)) other.set(m, (other.get(m) ?? 0) + h.households); } } }
    }
    const rows = [...sums].map(([date, asil]) => { const at = other.get(date); return { date, households: Math.max(asil, at ?? 0), asil, ...(other.size > 0 ? { hogangnono: at ?? null } : {}) }; });
    return { ...env, data: { total_households: rows.reduce((n, r) => n + r.households, 0), rows }, note: `세대수 of the apartments completed (입주) in each ${a.each}, ${together(places)}; months to come are what is planned now, and far years are few because not all is planned yet. ${other.size > 0 ? `households is the larger count of 아실 (asil) and 호갱노노 (hogangnono, from July 2023 on): each leaves some complexes out, 아실 above all from 2026 on (서울 2026: 4,165 of 24,111)${until !== undefined ? `; 호갱노노 was read to ${until.slice(0, 7)} only, so later months are 아실's and too low: ask for them apart` : ""}` : `아실 leaves out many complexes from 2026 on (서울 2026: 4,165 households where 호갱노노 has 24,111), so ${places[0]!.code === "" ? "these sums of all of Korea are far too low from there on: a 시·도 by name is counted at both sites" : whole ? "a sum can be too low" : "with 호갱노노 not answering now these sums are too low"}`}` };
  }
  if (places[0]!.code === "") return bad("the complexes of all of Korea are too many for one list: name a 시·도 or 시군구, or give each: \"month\" for the sums.");
  const all: Row[] = []; let env: Envelope = bad("nothing was asked");
  for (const p of places) { const got = await rowsOf(ctx, "/app/data/data_movein.jsp", { area: p.code, order: "movein_yyyymm", orderby: "asc", ...span }); env = got.env; if (!env.ok) return env; all.push(...got.rows); }
  const rows = all.filter((r) => typeof r.name === "string").map((r) => ({ name: r.name, area: String(r.addr).trim(), movein: monthOf(r.movein), households: count(r.household) })).sort((x, y) => String(x.movein).localeCompare(String(y.movein)));
  const got = to >= HOGANG_FROM ? await completed(ctx, places, from, to) : undefined, own = rows.length;
  const bare = (x: unknown): string => String(x).replace(/\(.*?\)|\s/g, ""), nth = (m: string): number => Number(m.slice(0, 4)) * 12 + Number(m.slice(5, 7));
  for (const h of got?.homes ?? []) {
    const r = REGIONS.find((x) => x.code === h.code.slice(0, 5)), gu = r?.name.split(" ").at(-1)!.replace(/^(..+)[시군구]$/, "$1"), month = h.movein.slice(0, 7);
    const same = rows.find((x) => (gu === undefined || x.area.includes(gu)) && (bare(x.name).includes(bare(h.name)) || bare(h.name).includes(bare(x.name)) || (Math.abs((x.households ?? 0) - h.households) <= 3 && Math.abs(nth(String(x.movein)) - nth(month)) <= 6)));
    if (same === undefined) rows.push({ name: h.name, area: r === undefined ? places[0]!.name : `${r.province} ${r.name}`, movein: month, households: h.households });
    else if (h.households > (same.households ?? 0)) same.households = h.households;   // 아실 leaves the 임대 of some out: 영등포자이디그니티 539 of 707
  }
  rows.sort((x, y) => String(x.movein).localeCompare(String(y.movein))); const added = rows.length - own;
  const more = to >= kst(ctx).slice(0, 7) ? await alsoAtKb(ctx, places, rows, from, to) : undefined, sum = (l: ReadonlyArray<{ households?: number | null }>): number => l.reduce((n, r) => n + (r.households ?? 0), 0);
  const besides = more === undefined || more.length === 0 ? "" : `; also_at_kb: ${more.length} more with ${sum(more)} households that KB plans for these months and the list has not: add them (${rows.length + more.length} complexes, ${sum(rows) + sum(more)} households together)${more.some((r) => r.at_edge === true) ? "; at_edge: may stand just outside the region" : ""}`;
  return { ...env, data: { total: rows.length, total_households: sum(rows), rows: rows.slice(0, a.size), ...(more !== undefined && more.length > 0 ? { also_at_kb: more } : {}) }, note: `${rows.length + (more?.length ?? 0) === 0 ? "None listed, which does not prove that none is planned (호갱노노 has nothing of 세종 at all): applyhome_results of the 시·도 names the new complexes, each with its movein. " : ""}apartments to be completed (입주 예정) from ${from} to ${to}, ${together(places)}, as planned now; the months move${besides}. ${got === undefined ? "아실 leaves out many complexes, large ones too" : `The list is 아실's ${own} and ${added} more that only 호갱노노 has${got.until !== undefined ? `; 호갱노노 was read to ${got.until} only, so later ones can be missing: ask for them apart, with from` : ""}; a few can be missing still`}: ${more === undefined ? `kbland_area_complexes({"region": "${a.region}", "kinds": ["분양권"]}) and ` : "KB's list was read beside it; "}naverpresale_schedule_list({"region": "${a.region}", "stage": ["입주예정"]}) can have others${rows.length > a.size ? `; ${a.size} of ${rows.length} (size)` : ""}` };
}

/** 용인시 수지구 (41465) is of 용인시, which 아실 knows as 4146: the 시 as a whole, for what is not told by its 구. */
const cityOf = (p: Place): Place => { const m = /^(\S+도 \S+시) \S+구$/.exec(p.name); return m !== null && p.code.length === 5 ? { code: p.code.slice(0, 4), name: m[1]! } : p; };
const oneEach = (places: Place[]): Place[] => [...new Map(places.map((p) => [p.code, p])).values()];
const UNSOLD: Record<string, InputField> = {
  region: REGION,
  from: { type: "string", description: "YYYY-MM. Left out: two years ago" },
  to: { type: "string", description: "YYYY-MM. Left out: the newest" },
};
/** A month 아실 has as 0 between two like months of a hundred homes or more was not counted (음성군 2025-07: 0, and 898 at the ministry), not sold out. */
export function notCounted(list: ReadonlyArray<readonly [string, number]>): Set<string> {
  const l = [...list].sort(([x], [y]) => x.localeCompare(y));
  return new Set(l.filter(([, n], i) => { const a = l[i - 1]?.[1] ?? 0, b = l[i + 1]?.[1] ?? 0; return n === 0 && Math.min(a, b) >= 100 && Math.max(a, b) <= 2 * Math.min(a, b); }).map(([m]) => m));
}
async function unsold(given: Args, ctx: ConnectorContext): Promise<Envelope> {
  const v = validateInput(UNSOLD, given); if (!v.ok) return bad(v.errors.join("; "));
  const a = v.value as { region: string; from?: string; to?: string };
  for (const k of ["from", "to"] as const) if (a[k] !== undefined && !MONTH.test(a[k]!.slice(0, 7))) return bad(`${k} is a month, YYYY-MM.`);
  const named = await placesNamed(ctx, a.region); if (!Array.isArray(named)) return named;
  const places = oneEach(named.map(cityOf)), much = tooMany(places); if (much) return much;
  if (places.some((p) => p.code.length === 10)) return bad(`미분양 is counted by 시군구: give the 구 or 시 of ${together(places)}.`);
  const from = (a.from ?? `${Number(kst(ctx).slice(0, 4)) - 2}${kst(ctx).slice(4, 7)}`).slice(0, 7), to = a.to?.slice(0, 7), sums = new Map<string, number>(), holes = new Set<string>(); let env: Envelope = bad("nothing was asked");
  for (const p of places) {
    const got = await rowsOf(ctx, "/app/data/data_unsoldapt_list.jsp", { area: p.code, order: "yyyymm", orderby: "desc" }); env = got.env; if (!env.ok) return env;
    for (const m of notCounted(got.rows.flatMap((r) => { const m = monthOf(r.yyyymm); return m === null ? [] : [[m, count(r.sum) ?? 0] as const]; }))) if (m >= from && (to === undefined || m <= to)) holes.add(m);
    for (const r of got.rows) { const m = monthOf(r.yyyymm); if (m !== null && m >= from && (to === undefined || m <= to)) sums.set(m, (sums.get(m) ?? 0) + (count(r.sum) ?? 0)); }
  }
  const rows = [...sums].sort(([x], [y]) => x.localeCompare(y)).map(([month, homes]) => ({ month, homes: holes.has(month) ? null : homes }));
  const missing = [...holes].sort(), lost = missing.length === 0 ? "" : `; homes null (${missing.join(", ")}): 아실 lacks that month${places.length > 1 ? " of a place" : ""}, which does not mean 0. The official count: kosis_data({"org": "116", "table": "DT_MLTM_2082", "cycle": "M", "start": "${missing[0]!.replace("-", "")}", "end": "${missing[0]!.replace("-", "")}", "obj1": "ALL", "obj2": "ALL", "obj3": "ALL"})`;
  return { ...env, data: { rows }, note: rows.length === 0 ? `아실 has no 미분양 for ${together(places)} from ${from}${to ? ` to ${to}` : ""}.` : `unsold new homes (미분양, 호) at the end of each month, ${together(places)}, from the ministry's count; the newest is ${rows.at(-1)!.month}${named.length === 1 && places[0]!.code !== named[0]!.code ? `; the count is of the whole 시, there is none for ${named[0]!.name.split(" ").at(-1)!} alone` : ""}${lost}` };
}

const RANKING: Record<string, InputField> = {
  region: REGION,
  by: { type: "string", default: "traded", enum: ["traded", "highest", "lowest"], words: { 거래량: "traded", count: "traded", 최고가: "highest", max: "highest", 최저가: "lowest", min: "lowest" }, description: "traded: the most trades; highest, lowest: the dearest or cheapest trade" },
  trade: { type: "string", default: "sale", enum: ["sale", "jeonse", "monthly"], words: TRADE_WORDS, description: "sale 매매, jeonse 전세, monthly 월세" },
  days: { type: "integer", max: 3650, description: "Over the last so many days (30, 90), instead of from. Without both: a year" },
  from: { type: "string", description: "First day, YYYY-MM-DD" },
  to: { type: "string", description: "Last day, YYYY-MM-DD. Left out: today" },
  area: { type: "integer", description: "Exclusive ㎡: 59, 74 or 84; or give pyeong" },
  pyeong: { type: "integer", description: "공급 평, e.g. 34" },
  size: { type: "integer", default: 30, max: 100, description: "How many" },
};
async function ranking(given: Args, ctx: ConnectorContext): Promise<Envelope> {
  const v = validateInput(RANKING, given); if (!v.ok) return bad(v.errors.join("; "));
  const a = v.value as { region: string; by: string; trade: string; days?: number; from?: string; to?: string; area?: number; pyeong?: number; size: number };
  if (a.days !== undefined && a.from !== undefined) return bad("give days or from, not both.");
  if (a.area !== undefined && ![59, 74, 84].includes(a.area)) return bad(`area is 59, 74 or 84 (exclusive ㎡) here; for another size give pyeong, e.g. pyeong: ${Math.round(a.area / 2.5)}.`);
  const from = dayOfMonth(a.from, false) ?? kst(ctx, -Math.max(1, a.days ?? 365)), to = dayOfMonth(a.to, true) ?? kst(ctx);
  for (const [k, d] of [["from", from], ["to", to]] as const) if (!DAY.test(d)) return bad(`${k} is a day, YYYY-MM-DD.`);
  const places = await placesNamed(ctx, a.region); if (!Array.isArray(places)) return places;
  const much = tooMany(places); if (much) return much;
  const part = (d: string, k: "s" | "e"): Record<string, string> => ({ [`${k}Y`]: d.slice(0, 4), [`${k}M`]: String(Number(d.slice(5, 7))), [`${k}D`]: String(Number(d.slice(8))) });
  // It has no ranking of a 시 with 구 (수원시): each 구 has its first hundred, so the first hundred of all of them are there.
  const traded = a.by === "traded", all: Row[] = []; let env: Envelope = bad("nothing was asked");
  for (const p of places) {
    const got = await rowsOf(ctx, `/app/data/${traded ? "data_ranking_large" : "data_ranking"}.jsp`, { apt: "", area: p.code, theme: traded ? "count" : a.by === "highest" ? "max" : "min", deal: { sale: "1", jeonse: "2", monthly: "3" }[a.trade]!, range: a.area !== undefined ? String(a.area) : a.pyeong !== undefined ? pyeongCode(a.pyeong, "70") : "0", ...part(from, "s"), ...part(to, "e"), ...(traded ? { maxV: "" } : {}) });
    env = got.env; if (!env.ok) return env;
    all.push(...got.rows);
  }
  const worth = (r: Row): number => (traded ? count(r.value) : Object.values(rentOf(r.price)).at(-1)) ?? 0;
  if (places.length > 1) all.sort((x, y) => (a.by === "lowest" ? worth(x) - worth(y) : worth(y) - worth(x)));
  const rows = all.map((r, i) => (traded ? { rank: i + 1, name: r.name, area: r.addr, trades: count(r.value) } : { rank: i + 1, name: r.name, area: r.addr, price: r.price, ...rentOf(r.price), month: monthOf(String(r.yyyymm ?? "").replace(/^(\d{2})년/, "20$1년")), 평: count(r.m2), floor: count(r.floor) }));
  const homes = traded && a.trade === "sale" && rows.length > 0, named = (rows as Row[]).slice(0, a.size);
  const rights = homes ? await rightsSold(ctx, named.map((r) => ({ name: String(r.name), where: String(r.area) })), [...new Set(places.map((p) => districtCode(p.code)))], monthsBetween(from, to), from, to) : undefined;
  if (rights !== undefined) named.forEach((r, i) => { if (rights[i]! > 0) r.presale_rights = rights[i]!; });
  // Its list of 강남구 for 2026 began with 185억: 에테르노청담 (218억) and PH129 (195억) are not at 아실.
  let missing: Row[] | undefined;
  const dearest = a.by === "highest" && a.trade === "sale" && a.area === undefined && a.pyeong === undefined, codes = [...new Set(places.map((p) => districtCode(p.code)))], months = monthsBetween(from, to);
  if (dearest && rows.length > 0 && codes.length <= CHECKED_PLACES && codes.every((c) => /^\d{5}$/.test(c)) && months.length <= CHECKED_MONTHS) {
    const known: Array<Deal[] | undefined> = []; for (const c of codes) known.push(await dealsOf(ctx, "sale", c, months));
    const dongs = places.every((p) => p.code.length === 10) ? places.map((p) => p.name.split(" ").at(-1)!) : undefined, shown = rows.slice(0, a.size) as Row[];
    if (known.every((k) => k !== undefined)) {
      const least = Number(shown.at(-1)!["price_만원"] ?? 0), there = new Set(shown.map((r) => `${String(r["price_만원"])}|${String(r.month)}`)), best = new Map<string, Deal>();
      for (const d of (known as Deal[][]).flat()) if (d.date >= from && d.date <= to && d.won > least && (dongs === undefined || dongs.some((x) => isPlace(d.dong, x) || d.dong.startsWith(`${x} `))) && (best.get(`${d.dong}|${d.name}`)?.won ?? 0) < d.won) best.set(`${d.dong}|${d.name}`, d);
      missing = [...best.values()].filter((d) => !there.has(`${d.won}|${d.date.slice(0, 7)}`)).sort((x, y) => y.won - x.won).slice(0, 10).map((d) => ({ name: d.name, dong: d.dong, "price_만원": d.won, date: d.date, "전용_㎡": d.m2, floor: d.floor }));
    }
  }
  const lacks = !dearest ? "" : missing === undefined ? "; 아실 has not every complex (the two dearest of 강남구 in 2026 were missing): for the very dearest datagokr_apt_trades" : missing.length > 0 ? `; ministry_has: ${missing.length} trades this dear that 아실 does not show, from the ministry's contracts (a complex 아실 lacks, or one it writes otherwise): put them into the order` : "; the ministry has no dearer one";
  return { ...env, data: { rows: rows.slice(0, a.size), ...(missing !== undefined && missing.length > 0 ? { ministry_has: missing } : {}) }, note: `${rows.length === 0 ? "아실 lists none: " : ""}${traded ? "complexes by the number of" : `the ${a.by} of the`} ${{ sale: "매매", jeonse: "전세", monthly: "월세" }[a.trade]!} trades from ${from} to ${to}, ${together(places)}${lacks}; trades of the last 30 days are still being reported${traded && a.trade === "sale" ? "; 아실 counts trades cancelled afterwards (해제) too, so it can be a few more than the ministry's (datagokr_apt_trades)" : ""}${homes ? `; a very high count, most of all of a 도시형 or public complex, can be one sale of a whole building or homes sold to their tenants (분양전환); ${rightsNote(rights, places[0]!.name)}` : ""}${rows.length > a.size ? `; ${a.size} of ${rows.length} (size)` : ""}${rows.length >= 90 * places.length ? "; 아실 ranks no more than the first hundred of a region: more had trades" : ""}${!traded ? "; 도시형생활주택 and small homes are among them" : ""}` };
}

const ZONE_KINDS = ["빌라", "단독", "다가구", "상업용", "토지"] as const;
const ZONE: Record<string, InputField> = {
  zone: { type: "string", required: true, description: "The 재개발 구역 by name: \"한남3구역\", \"노량진1구역\", \"성수전략정비구역 1지구\"" },
  from: { type: "integer", description: "First year, since 2006. Left out: the last three years" },
  kinds: { type: "array", items: { type: "string", enum: [...ZONE_KINDS] }, description: "빌라, 단독, 다가구, 상업용, 토지. Left out: all" },
  size: { type: "integer", default: 50, max: 300, description: "How many, the newest first" },
};
/** 한남제3재정비촉진구역, 한남3구역 and "재개발 한남3재정비촉진구역" are one: 한남3. */
export const zoneCore = (name: string): string => name.replace(/재정비촉진|도시환경|주택|재개발|재건축|정비사업|정비|사업|전략|뉴타운|구역|지구|조합|\s/g, "").replace(/제(?=\d)/g, "").replace(/(\d)R/gi, "$1");
/** What was sold inside one 재개발 구역: the ministry's contracts are by 동, and only a map of the 구역 tells which lie in it. */
interface ZoneDeal { date: string; kind: string; address: string; "price_만원": number | null; "대지_㎡": number | null; "대지_평당_만원": number | null; "전용_㎡"?: number | null; "건물_㎡"?: number; not_in_ministry_list?: true }
const perPyeong = (won: number | null, m2: number | null): number | null => (won !== null && m2 !== null && m2 > 0 ? Math.round(won / (m2 / 3.305785)) : null);
/**
 * Sets each 빌라 and house beside the ministry's list of its month: 아실 rounds the price to ten million won, leaves out the 대지지분 of a 빌라
 * and does not mark contracts cancelled afterwards. The same contract is the same day, sizes and rounded price (and the lot of a 빌라: a house has its lot hidden).
 */
async function besideMinistry(ctx: ConnectorContext, deals: ZoneDeal[], at: { x: number; y: number }): Promise<void> {
  const homes = deals.filter((r) => /빌라|단독|다가구/.test(r.kind)); if (homes.length === 0 || !ctx.usable("datagokr")) return;
  const gu = homes[0]!.address.split(" ")[0]!, named = regionsNamed(gu); let region = named.length === 1 ? `${named[0]!.province} ${named[0]!.name}` : undefined;
  // 중구 or 강서구 is in several cities: the place on the map tells which.
  if (region === undefined && ctx.usable("kakao")) {
    const k = await ctx.get("kakao", "/v2/local/geo/coord2regioncode.json", { params: { x: String(at.x), y: String(at.y) } }), d = k.ok && isRecord(k.data) && Array.isArray(k.data["documents"]) ? k.data["documents"].find(isRecord) : undefined;
    if (d !== undefined) region = `${String(d["region_1depth_name"])} ${String(d["region_2depth_name"])}`;
  }
  if (region === undefined) return;
  const lists = [...new Set(homes.map((r) => `${r.kind === "빌라" ? "villa" : "house"} ${r.date.slice(0, 7).replace("-", "")}`))].slice(0, 40), near = (x: unknown, y: number | null | undefined): boolean => Math.abs(Number(x) - (y ?? 0)) < 0.02;
  for (let i = 0; i < lists.length; i += 4) await Promise.all(lists.slice(i, i + 4).map(async (l) => {
    const [home, m] = l.split(" "), env = await ctx.use("datagokr_home_deals", { region, home, kind: "sale", from: m, to: m }); if (!env.ok || !isRecord(env.data) || !Array.isArray(env.data["rows"])) return;
    const rows = env.data["rows"].filter(isRecord);
    for (const v of homes) {
      const villa = v.kind === "빌라"; if (villa !== (home === "villa") || v.date.slice(0, 7).replace("-", "") !== m) continue;
      const same = rows.find((r) => r["date"] === v.date && Math.abs(Number(r["price_man_won"]) - (v["price_만원"] ?? 0)) <= 500 && (villa ? v.address.endsWith(` ${String(r["jibun"])}`) && near(r["area_m2"], v["전용_㎡"]) : near(r["land_m2"], v["대지_㎡"])));
      if (same === undefined) { v.not_in_ministry_list = true; continue; }
      v["price_만원"] = Number(same["price_man_won"]); if (villa && Number(same["land_m2"]) > 0) v["대지_㎡"] = Number(same["land_m2"]);
      v["대지_평당_만원"] = perPyeong(v["price_만원"], v["대지_㎡"]);
    }
  }));
}
async function zoneTrades(given: Args, ctx: ConnectorContext): Promise<Envelope> {
  const v = validateInput(ZONE, given); if (!v.ok) return bad(v.errors.join("; "));
  const a = v.value as { zone: string; from?: number; kinds?: string[]; size: number }, core = zoneCore(a.zone), year = Number(kst(ctx).slice(0, 4)), from = a.from ?? year - 2;
  if (core === "") return bad(`"${a.zone}" names no 구역.`, ['zone: "한남3구역"']);
  if (from < 2006 || from > year) return bad(`from is a year from 2006 to ${year}.`);
  // Where it lies: from Naver's list of 구역, and from the office or signs of the 조합 on Kakao Map.
  const points: Array<{ x: number; y: number }> = [], near = (x: number, y: number): void => { if (Number.isFinite(x) && Number.isFinite(y) && !points.some((p) => Math.abs(p.x - x) < 0.006 && Math.abs(p.y - y) < 0.006)) points.push({ x, y }); };
  const naver = await ctx.use("naverland_search", { keyword: a.zone, kind: "redevelopmentAreas" });
  for (const r of naver.ok && isRecord(naver.data) && Array.isArray(naver.data["list"]) ? naver.data["list"].filter(isRecord) : []) if (zoneCore(String(r["name"])) === core && isRecord(r["coordinates"])) near(Number(r["coordinates"]["xCoordinate"]), Number(r["coordinates"]["yCoordinate"]));
  if (points.length === 0 && ctx.usable("kakao")) {
    // "광명11구역 재개발" finds nothing there and "광명11구역" its 조합: with the word first, then without.
    for (const query of new Set([/재개발|재건축/.test(a.zone) ? a.zone : `${a.zone} 재개발`, a.zone.replace(/\s*(?:재개발|재건축)\s*/g, " ").trim()])) if (points.length === 0) {
    const k = await ctx.get("kakao", "/v2/local/search/keyword.json", { params: { query, size: "5" } });
    for (const d of k.ok && isRecord(k.data) && Array.isArray(k.data["documents"]) ? k.data["documents"].filter(isRecord) : []) near(Number(d["x"]), Number(d["y"]));
    }
  }
  if (points.length === 0) return bad(`No 재개발 구역 "${a.zone}" was found on Naver or Kakao Map.`, [`naverland_search({"keyword": "<동 or 구>", "kind": "redevelopmentAreas"}) lists the 구역 of a place with their names`]);
  const seen = new Map<string, string>(); let zone: { key: string; title: string } | undefined, env: Envelope = bad("nothing was asked");
  for (const p of points.slice(0, 3)) {
    env = await ctx.get("asil", "/json/data_redevelop.jsp", { params: { os: "pc", user: "1", type: "0", step: "0", mode: "7168", s_lat: (p.y - 0.012).toFixed(5), e_lat: (p.y + 0.012).toFixed(5), s_lng: (p.x - 0.015).toFixed(5), e_lng: (p.x + 0.015).toFixed(5) } });
    if (!env.ok) return env;
    // Its list is no JSON: the outline of each 구역 stands in quotes unescaped.
    const text = typeof env.data === "string" ? env.data : JSON.stringify(env.data);
    for (const m of text.matchAll(/"key":"([^"]+)","title":"([^"]*)"/g)) seen.set(m[1]!, m[2]!);
    const hit = [...seen].find(([, t]) => zoneCore(t) === core); if (hit) { zone = { key: hit[0], title: hit[1] }; break; }
  }
  if (zone === undefined) return bad(`아실 has no 구역 "${a.zone}" where it lies${seen.size > 0 ? "; there it has the ones below" : ""}.`, [...seen.values()].slice(0, 12).map((t) => `zone: "${t.replace(/^(?:재개발|재건축)\s*/, "")}"`));
  const got = await ctx.get("asil", "/json/data_price_redevelop_v2.jsp", { params: { max_year: String(year), min_year: String(from), key: zone.key, min_price: "0", max_price: "9999", min_py: "0", max_py: "9999", order: "1", sortType: "dealdate", danji: "34567" }, headers: { Referer: `https://asil.kr/redevelop/real_price_new.jsp?os=pc&key=${zone.key}` } });
  if (!got.ok) return got;
  // No trade is "[]"; a request it does not take for one of its own page's gets "[" and no more.
  if (!Array.isArray(got.data)) return { ...got, ok: false, cause: "upstream_error", error: "아실 answered without a list of trades, which does not mean there were none: the site may have changed, or is refusing for a while.", next_steps: [`datagokr_home_deals({"region": "<구 동>"}) has the trades of the whole 동`] } as Envelope;
  // m2 is the plot of a 단독 and the 토지 itself, but of a 빌라 its 전용면적 (checked against the ministry's contracts), never its share of the land.
  const all = got.data.filter(isRecord).map((r) => { const won = manwon(r["money"]), m2 = count(r["m2"]), floor = count(r["bldg_m2"]), kind = String(r["typename"] ?? "") || "단독·다가구", villa = kind === "빌라"; return {
    date: String(r["dealdate"] ?? "").replace(/\./g, "-"), kind, address: String(r["addr"] ?? ""), "price_만원": won, "대지_㎡": villa || m2 === 0 ? null : m2, "대지_평당_만원": villa ? null : perPyeong(won, m2), ...(villa ? { "전용_㎡": m2 } : floor !== null && floor > 0 ? { "건물_㎡": floor } : {}) } as ZoneDeal; })
    .filter((r) => a.kinds === undefined || a.kinds.some((k) => r.kind.includes(k))).sort((x, y) => y.date.localeCompare(x.date));
  const shown = all.slice(0, a.size), villas = shown.filter((r) => r.kind === "빌라"); await besideMinistry(ctx, shown, points[0]!);
  const without = villas.filter((r) => r["대지_㎡"] === null).length, missing = shown.filter((r) => r.not_in_ministry_list).length;
  return { ...got, params: { zone: zone.title, from }, data: { zone: zone.title, rows: shown }, note: [
    all.length === 0 ? `아실 has no trade in ${zone.title} from ${from}${a.kinds ? ` of ${a.kinds.join(", ")}` : ""}: from: 2006 gives all there are` : `${all.length} trades inside ${zone.title} from ${from}, the newest first${all.length > a.size ? `; ${a.size} are shown, size gives more` : ""}`,
    "대지_㎡ of a 빌라 is its share of the land (대지지분), from the ministry's record of the same contract; 전용_㎡ is its floor area. In a 재개발 the land counts: compare by 대지_평당_만원, and a small share costs more a 평. Very small 토지 are slivers or shares, and one deal may be written as several of them on one day",
    ...(without > 0 ? [`for ${without} of ${villas.length} 빌라 the 대지지분 was not found (대지_㎡ null): do not take 전용_㎡ for it`] : []),
    ...(missing > 0 ? [`${missing} marked not_in_ministry_list are not among the contracts the ministry holds good now: most likely cancelled (해제) or corrected afterwards, so do not quote them as prices paid`] : []),
    "prices of 토지 and 상업용 are 아실's, rounded to 1,000만원, and a cancelled one is not marked",
    "아실's sorting of the ministry's contracts into the 구역: newly reported ones come later than in datagokr_home_deals, and whether a buyer may still take over the 조합원 자격 is not said: ask the 조합",
    `매물 there now and the stage: naverland_area_listings({"near": "${a.zone}", "kinds": ["재개발"]}), naverland_search({"keyword": "${a.zone}", "kind": "redevelopmentAreas"})`].join(". ") };
}

export const asil: ConnectorModule = {
  tools: {
    listing_change: { description: "How many 매물 there were on a day of the past and are now, by 구, 동 or complex: \"길음동 래미안 매물 한 달 전보다 늘었어?\" is {region: \"성북구 길음동\", name: \"래미안\"}; \"서울에서 매물 제일 많이 준 구\": {region: \"서울\"}. Naver and KB have only the 매물 of now.", input: LISTING, effect: "read", handler: listingChange },
    new_highs: { description: "신고가 as 아실 lists them, with the 세대수 of each complex, by day of the contract. It has fewer than KB (10 of 16 in 송파구, 24 of 29 in 노원구, December 2026): for \"이번 달 신고가\" or the largest rises take kbland_price_records.", input: HIGHS, effect: "read", handler: newHighs },
    below_peak: { description: "Recent trades far below the highest price ever of the same complex and size (최고가 대비 하락 거래), the largest fall first.", input: DROPS, effect: "read", handler: belowPeak },
    price_moves: { description: "Complexes whose highest price of the last month (or week) rose or fell most against the month (week) before. For single trades that fell or rose (하락 거래, 급락, 급매), with 직거래 marked, take kbland_price_records.", input: MOVES, effect: "read", handler: priceMoves },
    movein: { description: "입주물량: the apartments to be completed in a region with month and 세대수 (아실, 호갱노노 and KB put together), or the 세대수 of each month or year, past ones too: \"내년 하남 입주 예정 단지\", \"서울 연도별 입주물량\".", input: MOVEIN, effect: "read", handler: movein },
    unsold: { description: "미분양: unsold new homes of a 시·도 or 시군구, month by month.", input: UNSOLD, effect: "read", handler: unsold },
    redevelopment_trades: { description: "실거래가 inside one 재개발 구역: \"한남3구역 빌라 얼마에 거래됐어?\", \"노량진1구역 대지지분 평당 얼마?\": each 빌라, 단독, 다가구, 상가 and 토지 sold there with date, address, 대지지분 and price a 평 of land. The ministry's lists go by 동 and cannot tell which lie in the 구역.", input: ZONE, effect: "read", handler: zoneTrades },
    ranking: { description: "Complexes of a region by the number of trades, 매매, 전세 or 월세 (\"올해 강남구 전세 거래 제일 많은 단지\": {region: \"강남구\", trade: \"jeonse\", from: \"2026-01-01\"}, one call), or its dearest or cheapest trades, over the days asked.", input: RANKING, effect: "read", handler: ranking },
  },
};
