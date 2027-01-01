// datagokr_apt_trades: the ministry keeps a contract that was cancelled afterwards in its list, marked "O". Counted with
// the sales it became the highest price of a month (Mapo, October 2026: 3.4 billion won, cancelled on November 2).
import type { ConnectorContext, ConnectorModule, SoftError } from "../src/connectors/api.js";
import { validateInput } from "../src/connectors/input.js";
import type { InputField } from "../src/connectors/schema.js";
import { PART_OF, type Envelope, type PartOf } from "../src/core/types.js";
import { entryVisa, travelAlert } from "./datagokr-travel.js";
import { benefits, BENEFITS_INPUT } from "./datagokr-benefits.js";
import { RENT_YIELD, rentYield } from "./datagokr-yield.js";
import { APT_MOVES, aptMoves, threeBack } from "./datagokr-moves.js";
import { formerlySaid, REGIONS, regionsNamed, replaced, type Region, inDong, placesApart } from "./datagokr-regions.js";
import { dongOf, isEnv, onlyDistricts, withDong } from "./datagokr-dong.js";

type Obj = Record<string, unknown>;
const obj = (v: unknown): Obj | undefined => (typeof v === "object" && v !== null && !Array.isArray(v) ? (v as Obj) : undefined);

/** The dearest sale of 기장군 in a month was of a 분양권: the ministry keeps those in a list of their own, and nothing here said so. */
/** This month with no contract yet: on 1 January every district had none, which is not a market standing still. */
const fewYet = (args: Obj, ctx: ConnectorContext, env: Envelope): Envelope => {
  const now = new Date((ctx.now?.() ?? Date.now()) + 9 * 36e5).toISOString(), before = new Date(Date.UTC(Number(now.slice(0, 4)), Number(now.slice(5, 7)) - 2, 1)).toISOString().slice(0, 7).replace("-", "");
  return env.ok && String(args.month) === now.slice(0, 7).replace("-", "") && /"totalCount":\s*"?0\b/.test(JSON.stringify(env.data ?? "")) ? { ...env, note: [env.note, `none is reported for this month yet, which began ${Number(now.slice(8, 10)) === 1 ? "today" : `on the 1st, ${Number(now.slice(8, 10)) - 1} days ago`} (a contract may be reported within 30 days): it does not say that nothing sold. The newest months to read: ${before} and the one before`].filter(Boolean).join("; ") } : env;
};
const alsoRights = (env: Envelope): Envelope => (env.ok ? { ...env, note: [env.note, 'sales of a new apartment not registered yet (분양권, 입주권) are in a list of their own, often the dearest of the district: datagokr_home_deals with home: "presale_right"'].filter(Boolean).join("; ") } : env);
/**
 * The answer without cancelled contracts, saying how many there were. The provider's own total stays as it is and counts
 * them: whether rows are missing is told by the list as it came.
 */
export function withoutCancelled(env: Envelope): Envelope {
  const data = obj(env.data), response = obj(data?.response), body = obj(response?.body), items = obj(body?.items), list = items?.item;
  if (!env.ok || !Array.isArray(list)) return env;
  const sales = list.filter((r) => String(obj(r)?.cdealType ?? "").trim() === "");
  const n = list.length - sales.length;
  if (n === 0) return env;
  // A new object along the way: the answer in the cache is shared.
  const total = Number(body?.totalCount ?? list.length);
  return {
    ...env, [PART_OF]: total > list.length ? { here: list.length, total, rest: 'the same call with the argument "page" or more "rows"' } satisfies PartOf : null,
    data: { ...data, response: { ...response, body: { ...body, items: { ...items, item: sales } } } },
    note: [env.note, `${n} of the ${list.length} contracts were cancelled afterwards and are left out, as they are no sales (cancelled: true shows them, with cdealDay the day)`].filter(Boolean).join("; "),
  };
}

/** A month to come answers with no contracts and no error, which reads as "nothing was sold". */
function notYet(args: Obj, ctx: ConnectorContext): Envelope | undefined {
  const now = new Date((ctx.now?.() ?? Date.now()) + 9 * 3_600_000).toISOString().slice(0, 7).replace("-", ""), month = String(args.month ?? "");
  return /^\d{6}$/.test(month) && month > now ? { ok: false, cause: "bad_request", error: `month ${month} has not come yet (it is ${now} in Korea): there are no contracts of it. Nothing was sent.` } : undefined;
}
const called = (r: Region): string => `${r.code} ${r.province.startsWith(r.name) ? r.name : `${r.province} ${r.name}`}`;
const byWhere = ({ region, dong }: { region: string; dong: string }): Envelope => ({ ok: false, cause: "bad_request", error: `this reads a whole district; ${dong} is chosen with where.`, next_steps: [`Call again with region: "${region}" and where: {"umdNm": "${dong}"}.`] });
const VOLUME_HINT = "datagokr_apt_volume({region: \"서울\"}) counts the contracts of a whole city or province by district and month";
/**
 * A district by its code or its name. A code no longer in use answers with no contracts and no error, which reads as "no
 * sales there": it is refused with the codes of today.
 */
async function oneDistrict(run: (args: Obj) => Promise<Envelope>, args: Obj): Promise<Envelope> {
  const asked = String(args.region ?? "").trim();
  if (asked === "") return run(args);
  const code = /^(\d{5})(?:\d{5})?$/.exec(asked)?.[1];
  if (code !== undefined) {
    if (REGIONS.some((r) => r.code === code)) return run({ ...args, region: code });
    const now = replaced(code);
    // 29140, 광주 서구 before 2026-07-01, is all of 12240 now: only a district that was divided has to be chosen from.
    if (now.length === 1) return run({ ...args, region: now[0]!.code }).then((env) => ({ ...env, note: [env.note, `${code} is no code of today: this is ${called(now[0]!)}, the same district`].filter(Boolean).join("; ") }));
    return { ok: false, cause: "bad_request", error: `${code} is no district code of today: data.go.kr answers it with no contracts, which does not mean there were none.`,
      next_steps: [now.length > 0 ? `Call again with ${now.map(called).join(" or ")}; today's codes have the earlier months too.` : "Give the district's name instead, such as \"서울 마포구\"."] };
  }
  const found = regionsNamed(asked);
  if (found.length === 1) return run({ ...args, region: found[0]!.code });
  const old = found.length === 0 ? formerlySaid(asked) : undefined;
  if (old !== undefined) return { ok: false, cause: "bad_request", error: old.error, next_steps: [`Call again with region: ${old.now.map((n) => `"${n}"`).join(", then ")}; they have the earlier months too.`] };
  return { ok: false, cause: "bad_request", error: found.length === 0 ? `No district is called "${asked}".` : `"${asked}" stands for ${found.length} districts, and this reads one.`,
    next_steps: found.length === 0 ? ["Give the city or province and the district, such as \"서울 마포구\" or \"성남시 분당구\"."] : [`Choose one: ${found.slice(0, 30).map(called).join(", ")}`, `For apartments, ${VOLUME_HINT}`] };
}

/** One lease: the same building, day, floor, size, deposit and rent. */
const leaseOf = (r: Obj): string => [r.umdNm, r.jibun, r.aptSeq, r.aptNm ?? r.mhouseNm ?? r.offiNm, r.dealYear, r.dealMonth, r.dealDay, r.floor, r.excluUseAr, r.deposit, r.monthlyRent].map((x) => String(x ?? "").trim()).join("|");
/** How many leases repeat one before. */
const repeats = (list: readonly Obj[]): number => list.length - new Set(list.map(leaseOf)).size;
/** The ministry lists 3 to 6 of 100 leases twice, one of the two often without its contractType (분당구 2026-09: 64 rows of 1,020): counted as two they are too many. */
export function listedTwice(env: Envelope): Envelope {
  const item = obj(obj(obj(obj(env.data)?.response)?.body)?.items)?.item; if (!env.ok || !Array.isArray(item)) return env;
  const more = repeats(item as Obj[]);
  return more === 0 ? env : { ...env, note: [env.note, `${more} of these ${item.length} rows repeat another one (same complex, day, floor, size, deposit and rent): most likely one lease the ministry lists twice, in the same words or once with an empty contractType. Count it once, and take contractType from the row that has it`].filter(Boolean).join("; ") };
}

const VOLUME: Record<string, InputField> = {
  region: { type: "string", required: true, description: "A province or city (서울, 경기, 부산, 수원시), one district (서울 마포구) or 전국" },
  from: { type: "string", pattern: "^\\d{6}$", description: "First month, YYYYMM. Left out: two months before the last one" },
  to: { type: "string", pattern: "^\\d{6}$", description: "Last month, YYYYMM. Left out: this month" },
  kind: { type: "string", default: "sale", enum: ["sale", "rent"], description: "sale: 매매; rent: 전세 and 월세" },
};
const RTMS = { sale: "/1613000/RTMSDataSvcAptTrade/getRTMSDataSvcAptTrade", rent: "/1613000/RTMSDataSvcAptRent/getRTMSDataSvcAptRent" } as const;
/**
 * 마포래미안푸르지오1단지 to 4단지 and 상계주공14(고층) and (저층) are one complex to all who ask, on one lot, and were four and two here: the second most
 * sold of 마포구 was not among the ten. 정든마을(5단지)(신화) and (8단지)(한진) share a lot and are two: only a number or a height at the end is left out.
 */
const wholeName = (aptNm: string): string => aptNm.replace(/\s*(?:제?\d+단지|\((?:고층|저층)\))$/, "").trim() || aptNm;
/** How many complexes `busiest` names. */
const BUSIEST = 10;
const PAGE_ROWS = 1000, MOST_REQUESTS = 400, REPORT_DAYS = 30, DISTRICTS_AT_ONCE = 8;
const monthsOf = (from: string, to: string): string[] => {
  const out: string[] = [];
  for (let y = Number(from.slice(0, 4)), m = Number(from.slice(4)); y * 100 + m <= Number(to) && out.length < 600; m === 12 ? (y++, m = 1) : m++) out.push(String(y * 100 + m));
  return out;
};
const wonOf = (v: unknown): number => Number(String(v ?? "").replace(/,/g, ""));

const LAND_TRADE = "/1613000/RTMSDataSvcLandTrade/getRTMSDataSvcLandTrade";
const JIMOK_SAID: Readonly<Record<string, string>> = { 밭: "전", 논: "답", 대지: "대", 산: "임야", 공장: "공장용지", 창고: "창고용지" };
const LANDS: Record<string, InputField> = {
  region: { type: "string", required: true, description: "One district: \"양평군\", \"강남구\", \"성남시 분당구\"" },
  dong: { type: "string", description: "Only this 동, 읍, 면 or 리: \"역삼동\", \"양평읍\", \"강하면 전수리\"; several with commas" },
  from: { type: "string", pattern: "^\\d{6}$", description: "First month, YYYYMM. Left out: three months before the last one" },
  to: { type: "string", pattern: "^\\d{6}$", description: "Last month, YYYYMM. Left out: this month" },
  jimok: { type: "string", description: "지목: 대, 전 (밭), 답 (논), 임야, 공장용지, 창고용지, 잡종지, 과수원 ..." },
  zone: { type: "string", description: "용도지역: 계획관리, 보전관리, 자연녹지, 제2종일반주거, 개발제한구역 ..." },
  area_from: { type: "number", description: "Area in ㎡, at least (100평 = 330)" }, area_to: { type: "number", description: "Area in ㎡, at most" },
  shares: { type: "boolean", default: false, description: "Also sales of a share of a lot (지분)" },
};
const SHOP_KINDS = { shop: "/1613000/RTMSDataSvcNrgTrade/getRTMSDataSvcNrgTrade", factory: "/1613000/RTMSDataSvcInduTrade/getRTMSDataSvcInduTrade" } as const;
const SHOPS: Record<string, InputField> = {
  region: LANDS.region!, dong: { type: "string", description: "Only this 동, 읍, 면 or 리: \"역삼동\", \"성수동2가\"; several with commas" }, from: LANDS.from!, to: LANDS.to!,
  kind: { type: "string", default: "shop", enum: ["shop", "factory"], words: { 상가: "shop", 사무실: "shop", 건물: "shop", 꼬마빌딩: "shop", 공장: "factory", 창고: "factory" }, description: "shop: 상가, 사무실, 상업업무용 건물; factory: 공장, 창고, 지식산업센터" },
  part: { type: "string", default: "all", enum: ["all", "unit", "whole"], words: { 구분상가: "unit", 집합: "unit", 통건물: "whole", 일반: "whole", 꼬마빌딩: "whole" }, description: "unit: one shop or office of a building (구분상가, 집합); whole: a whole building with its land (통건물, 꼬마빌딩); all: both, summed up apart" },
  use: { type: "string", description: "Part of the 용도 of the building: 근린생활, 판매, 업무, 숙박, 교육연구 ..." },
  floor: { type: "integer", description: "Only this floor of a unit (1 for 1층)" },
  area_from: { type: "number", description: "Floor area in ㎡, at least" }, area_to: { type: "number", description: "Floor area in ㎡, at most" },
  shares: { type: "boolean", default: false, description: "Also sales of a share (지분)" },
};
/** Every row of the lists of these months; `failed` is the first answer that was none. */
async function salesOf(ctx: ConnectorContext, path: string, region: string, months: string[]): Promise<{ last?: Envelope; failed?: Envelope; all: Obj[] }> {
  const all: Obj[] = [], out: { last?: Envelope; failed?: Envelope } = {};
  const month = async (m: string): Promise<void> => {
    for (let page = 1, read = 0; out.failed === undefined; page++) {
      const env = await ctx.get("datagokr", path, { params: { _type: "json", LAWD_CD: region, DEAL_YMD: m, numOfRows: String(PAGE_ROWS), pageNo: String(page) } });
      if (!env.ok) { out.failed ??= env; return; }
      out.last = env;
      const body = obj(obj(obj(env.data)?.response)?.body), item = obj(body?.items)?.item, list = Array.isArray(item) ? item as Obj[] : obj(item) !== undefined ? [obj(item)!] : [];
      all.push(...list); read += list.length;
      if (list.length === 0 || read >= Number(body?.totalCount ?? 0)) return;
    }
  };
  for (let i = 0; i < months.length && out.failed === undefined; i += AT_ONCE) await Promise.all(months.slice(i, i + AT_ONCE).map(month));
  return { ...out, all };
}
const HOMES: Record<string, InputField> = {
  region: { type: "string", required: true, description: "One district: its name (서울 강서구, 성남시 분당구) or its 5-digit code (11500)" },
  home: { type: "string", default: "villa", enum: ["villa", "officetel", "house", "presale_right"], words: { 분양권: "presale_right", 입주권: "presale_right", 전매: "presale_right" }, description: "villa: 빌라, 연립, 다세대; officetel: 오피스텔; house: 단독, 다가구, 원룸 건물; presale_right: 분양권 and 입주권 of new apartments sold on before they are registered (전매; only sold, never let). Apartments: datagokr_apt_trades, datagokr_apt_rents" },
  kind: { type: "string", default: "rent", enum: ["sale", "rent"], description: "sale: 매매; rent: 전세 and 월세, summed up apart. presale_right is always sale" },
  dong: { type: "string", description: "Only this 법정동, 읍, 면 or 리: \"화곡동\", \"기장읍\", \"효자동\" (1가 to 3가 together); several with commas. Left out: the whole district" },
  area_from: { type: "number", description: "Only homes of at least this many m² (exclusive area)" },
  area_to: { type: "number", description: "Only homes of at most this many m². A one-room home (원룸): 33" },
  from: { type: "string", pattern: "^\\d{6}$", description: "First month, YYYYMM. Left out: two months before the last one" },
  to: { type: "string", pattern: "^\\d{6}$", description: "Last month, YYYYMM. Left out: this month" },
};
/** A let whose deposit is at most this many monthly rents is what people call 월세; above it is 반전세. */
const SMALL_DEPOSIT = 24;
const HOME_RECORDS = { villa: "RH", officetel: "Offi", house: "SH", presale_right: "Silv" } as const, MOST_MONTHS = 60;
/** "Call again with a later from" was answered with one a month too early: the month that fits is said, and the call for the rest. */
const tooLong = (months: readonly string[]): Envelope => {
  const newest = months.slice(-MOST_MONTHS), rest = months.slice(0, -MOST_MONTHS).slice(-MOST_MONTHS);
  return { ok: false, cause: "bad_request", error: `${months.length} months are asked; one call reads at most ${MOST_MONTHS}.`, next_steps: [
    `The newest ${MOST_MONTHS} months: the same call with from: "${newest[0]!}", to: "${newest.at(-1)!}".`, `The months before them, if they are needed too: from: "${rest[0]!}", to: "${rest.at(-1)!}".`] };
};
const mean = (l: readonly number[]): number => Math.round(l.reduce((a, b) => a + b, 0) / l.length);
const median = (l: readonly number[]): number => { const s = [...l].sort((a, b) => a - b), h = s.length >> 1; return s.length % 2 === 1 ? s[h]! : Math.round((s[h - 1]! + s[h]!) / 2); };
/** What a list of prices comes to, in 만원. */
function priced(prices: readonly number[]): Obj {
  if (prices.length === 0) return { contracts: 0 };
  const l = [...prices].sort((a, b) => a - b);
  return { contracts: l.length, mean_man_won: mean(l), median_man_won: median(l), lowest_man_won: l[0]!, highest_man_won: l.at(-1)! };
}

const MOVERS: Record<string, InputField> = {
  from: { type: "string", pattern: "^\\d{8}$", required: true, description: "First day of the period, YYYYMMDD (for a week, its Monday). The change is counted from the close of the trading day before it" },
  to: { type: "string", pattern: "^\\d{8}$", description: "Last day of the period, YYYYMMDD (for a week, its Friday). Left out: the newest day there is" },
  market: { type: "string", default: "ALL", enum: ["ALL", "KOSPI", "KOSDAQ", "KONEX"], description: "ALL every market, KOSPI 코스피, KOSDAQ 코스닥, KONEX 코넥스" },
  order: { type: "string", default: "up", enum: ["up", "down"], description: "up: risen most first. down: fallen most first." },
  count: { type: "integer", default: 10, description: "How many stocks, 1 to 200" },
};
const PRICES = "/1160100/GetStockSecuritiesInfoService_V2/getStockPriceInfo_V2";
const DAY = 864e5, WHOLE_MARKET = 5000, MOST_DAYS = 70, RECENT_DAYS = 45, LONGEST = 800, AT_ONCE = 5;
const time = (d: string): number => Date.UTC(Number(d.slice(0, 4)), Number(d.slice(4, 6)) - 1, Number(d.slice(6)));
const ymd = (t: number): string => new Date(t).toISOString().slice(0, 10).replace(/-/g, "");

/** What one won put in before the first of the days has become, by stock. */
function grownOver(days: ReadonlyArray<readonly Obj[]>): Map<string, number> {
  const grown = new Map<string, number>();
  for (const day of days) for (const r of day) {
    const close = Number(r.clpr), reference = close - Number(r.vs), code = String(r.srtnCd);
    if (close > 0 && reference > 0) grown.set(code, (grown.get(code) ?? 1) * (close / reference));
  }
  return grown;
}

/**
 * A period too long to read every day of the whole market. Only the last weeks are read day by day; before them two
 * closes are compared, which is right for a stock with as many shares as before: a split, a bonus or a rights issue
 * always changes their number, though weeks later, which is why the last weeks are read whole. Of the stocks whose
 * number did change, those that could reach the ranking are returned: a reference price is lowered at most by the
 * number of new shares, and raised at most by that of the shares merged.
 */
function overLong(base: readonly Obj[], middle: readonly Obj[], recent: ReadonlyArray<readonly Obj[]>, o: { market: string; order: string; count: number }): { grown: Map<string, number>; check: string[] } {
  const start = new Map(base.map((r) => [String(r.srtnCd), r])), half = new Map(middle.map((r) => [String(r.srtnCd), Number(r.clpr)])), late = grownOver(recent);
  const grown = new Map<string, number>(), changed: Array<{ code: string; bound: number }> = [], up = o.order !== "down";
  for (const r of recent.at(-1) ?? []) {
    const code = String(r.srtnCd), first = start.get(code), was = Number(first?.clpr), mid = half.get(code), after = late.get(code);
    if (first === undefined || !(was > 0) || (o.market !== "ALL" && r.mrktCtg !== o.market)) continue;
    const shares = Number(r.lstgStCnt) / Number(first.lstgStCnt), plain = mid !== undefined && mid > 0 && after !== undefined ? (mid / was) * after : undefined;
    if (plain !== undefined && Math.abs(shares - 1) <= 0.01) grown.set(code, plain);
    else changed.push({ code, bound: plain === undefined || !(shares > 0) ? (up ? Infinity : 0) : up ? plain * Math.max(1, shares) : plain * Math.min(1, shares) });
  }
  const edge = [...grown.values()].sort((x, y) => (up ? y - x : x - y))[o.count - 1];
  return { grown, check: changed.filter((c) => edge === undefined || (up ? c.bound >= edge : c.bound <= edge)).map((c) => c.code) };
}

/**
 * Each stock's change over the days, the most changed first. A day's change is counted from the day's reference price
 * (close less `vs`), which the exchange lowers for a split or a bonus issue; two plain closes would show a fall of 60%
 * where there was none, and the number of shares follows only weeks later.
 */
export function movers(base: readonly Obj[], days: ReadonlyArray<readonly Obj[]>, o: { market: string; order: string; count: number }, grown = grownOver(days)): { rows: Obj[]; compared: number; added: number; adjusted: number } {
  const before = new Map(base.map((r) => [String(r.srtnCd), Number(r.clpr)]));
  const all: Array<Obj & { change_pct: number }> = [];
  let added = 0, compared = 0;
  for (const r of days.at(-1) ?? []) {
    if (o.market !== "ALL" && r.mrktCtg !== o.market) continue;
    const code = String(r.srtnCd), was = before.get(code), close = Number(r.clpr), factor = grown.get(code);
    if (was === undefined) added++;
    if (was === undefined || !(was > 0) || !(close > 0)) continue;
    compared++;
    if (factor === undefined) continue;   // over a long period: one that cannot reach the ranking
    const adjusted = Math.abs(close / was / factor - 1) > 0.01;
    all.push({ code, name: r.itmsNm, market: r.mrktCtg, close_before: adjusted ? Math.round(close / factor) : was, close, change_pct: Math.round((factor - 1) * 1e4) / 100, market_cap_won: Number(r.mrktTotAmt), ...(adjusted ? { adjusted: true } : {}) });
  }
  all.sort((x, y) => (o.order === "down" ? x.change_pct - y.change_pct : y.change_pct - x.change_pct));
  const rows = all.slice(0, o.count);
  return { rows, compared, added, adjusted: rows.filter((r) => r.adjusted === true).length };
}

/** From this share of a month's contracts on, those a company or a public body made are told in the note. */
const BODIES_SAID = 0.2;

/** Code 22: the day's requests of this key for this one service are used up. The portal counts by the Korean day. */
function quotaUsed(data: unknown): SoftError | undefined {
  const text = typeof data === "string" ? data : JSON.stringify(data ?? "");
  if (!/returnReasonCode(?:>|"\s*:\s*")22\b/.test(text) && !(/resultCode(?:>|"\s*:\s*")22\b/.test(text) && /LIMITED/.test(text))) return undefined;
  const left = 86_400 - Math.floor((Date.now() / 1000 + 9 * 3600) % 86_400);
  return {
    cause: "rate_limited", retry_in_s: left + 60,
    message: "data.go.kr 22: today's requests of this key for this service are used up (LIMITED_NUMBER_OF_SERVICE_REQUESTS_EXCEEDS_ERROR); it answers again after 00:00 Korean time. Other services of data.go.kr have their own count",
    next_steps: ["Do not send it again before midnight in Korea. Take another source until then, and say so: for land and building sales valuemap_trades or disco_sales; for homes naverland_trades or kbland_trades.",
      "How many a day the key has is on https://www.data.go.kr under 마이페이지 > 활용신청 현황 (often 1,000 or 10,000), where the owner can ask for more."],
  };
}

/**
 * HTTP 200 with no body at all. Every service here answers "none" in words (resultCode 03, totalCount 0), so this is a
 * fault of the gateway: 18 of 9,353 answers on housing permits were so on 2027-01-01, and read as "nothing there".
 */
function noBody(data: unknown, status: number): SoftError | undefined {
  if (status !== 200 || data !== "") return undefined;
  return {
    cause: "upstream_error", again: true,
    message: "data.go.kr answered with nothing at all (HTTP 200, 0 bytes), also when asked again. That is a fault on its side and does not mean that there is no data",
    next_steps: ["Call it again in some minutes; until it answers, tell the user that this part could not be read, not that there is none."],
  };
}

export const datagokr: ConnectorModule = {
  softError: (data, res) => noBody(data, res.status) ?? quotaUsed(data),
  tools: {
    apt_volume: {
      description: "How many apartments were sold or let in a whole city, province or district, by month, by district and by complex (올해 전세 거래 제일 많은 단지, 월세 많은 아파트), counted from every contract in the ministry's records (국토교통부 실거래가): 아파트 거래량, 매매 건수, 전월세 건수, 이번 달과 지난달 비교, 거래가 가장 많은 구. One call instead of one for each district; cancelled contracts are left out. by_month: contracts, mean price (만원) for sales, 전세 and 월세 for rents; by_district: the busiest first; busiest: the complexes with the most contracts over all these months, 전세 and 월세 apart.",
      input: VOLUME,
      async handler(args, ctx) {
        const v = validateInput(VOLUME, args);
        if (!v.ok) return { ok: false, cause: "bad_request", error: v.errors.join("; ") };
        const asked = String(v.value.region).trim(), code = /^(\d{5})(?:\d{5})?$/.exec(asked)?.[1], sale = v.value.kind === "sale";
        const places = code === undefined ? regionsNamed(asked) : REGIONS.some((r) => r.code === code) ? REGIONS.filter((r) => r.code === code) : replaced(code);
        const old = places.length === 0 ? formerlySaid(asked) : undefined;
        if (old !== undefined) return { ok: false, cause: "bad_request", error: old.error, next_steps: [`Call again with region: ${old.now.map((n) => `"${n}"`).join(", then ")}; they have the earlier months too.`] };
        const small = await onlyDistricts(args, ctx, (small) => ({ ok: false, cause: "bad_request", error: `the contracts are counted by whole districts, not by 동.`, next_steps: [`All of ${small.region}: datagokr_apt_volume({"region": "${small.region}"}).`, `Those of ${small.dong} in one month, whose number of rows is the count: datagokr_apt_${sale ? "trades" : "rents"}({"region": "${small.region}", "month": "<YYYYMM>", "where": {"umdNm": ${JSON.stringify(small.dong.includes(",") ? small.dong.split(", ") : small.dong)}}, "fields": ["aptNm", "dealDay", "excluUseAr"${sale ? ', "dealAmount"' : ', "deposit", "monthlyRent"'}]}).`] }));
        if (small !== undefined) return small;
        if (places.length === 0) return { ok: false, cause: "bad_request", error: `No place is called "${asked}".`, next_steps: ["Give a province or city (서울, 경기, 수원시) or a district with its city (서울 마포구)."] };
        const apart = placesApart(asked, places); if (apart.length > 0) return { ok: false, cause: "bad_request", error: `"${asked}" is the name of ${apart.length} places: ${apart.join(", ")}.`, next_steps: apart.map((n) => `region: "${n}"`) };
        const today = ymd(Date.now() + 9 * 36e5).slice(0, 6), back = new Date(Date.UTC(Number(today.slice(0, 4)), Number(today.slice(4)) - 3, 1));
        const to = v.value.to === undefined || String(v.value.to) > today ? today : String(v.value.to), from = v.value.from === undefined ? (to < today ? to : ymd(back.getTime()).slice(0, 6)) : String(v.value.from);
        const months = [from, to].every((m) => Number(m.slice(4)) >= 1 && Number(m.slice(4)) <= 12) ? monthsOf(from, to) : [];
        if (months.length === 0) return { ok: false, cause: "bad_request", error: `from (${from}) must be a month (YYYYMM) not after to (${to}).` };
        if (places.length * months.length > MOST_REQUESTS) return { ok: false, cause: "bad_request", error: `${places.length} districts for ${months.length} months need ${places.length * months.length} requests; one call makes at most ${MOST_REQUESTS}.`, next_steps: [`Ask for at most ${Math.floor(MOST_REQUESTS / places.length)} months at a time, or read the Korea Real Estate Board's monthly statistics: rone_tables({search: "거래현황"}).`] };
        let last: Envelope | undefined, failed: Envelope | undefined;
        // Asked for the busiest complex, AIs added up the first 8 or 15 of each month: one that was 16th in a month lost that month.
        const by = new Map<string, { complex: string; where: string; counts: Record<string, number>; renewed: Record<string, number>; repeated: Record<string, number>; bodies: number; names: Set<string> }>(), seen = new Set<string>();
        const count = (r: Obj, district: string): void => {
          const dong = String(r.umdNm ?? "").trim(), name = String(r.aptNm ?? "").trim(), lot = String(r.jibun ?? "").trim(), one = wholeName(name), key = `${district}|${dong}|${lot === "" ? String(r.aptSeq ?? "").trim() : lot}|${one}`, what = sale ? "sale" : wonOf(r.monthlyRent) === 0 ? "jeonse" : "monthly_rent";
          const c = by.get(key) ?? { complex: one, where: `${places.length > 1 ? `${district} ` : ""}${dong}`, counts: {}, renewed: {}, repeated: {}, bodies: 0, names: new Set<string>() }; c.names.add(name);
          if (sale) { const buyer = String(r.buyerGbn ?? "").trim(); if (buyer !== "" && !/^(?:개인|외국인)$/.test(buyer)) c.bodies++; }
          c.counts[what] = (c.counts[what] ?? 0) + 1; if (String(r.contractType ?? "").trim() === "갱신") c.renewed[what] = (c.renewed[what] ?? 0) + 1;
          if (!sale) { const lease = `${district}|${leaseOf(r)}`; if (seen.has(lease)) c.repeated[what] = (c.repeated[what] ?? 0) + 1; seen.add(lease); }
          by.set(key, c);
        };
        const busiestOf = (what: string): Obj[] => [...by.values()].filter((c) => c.counts[what] !== undefined).sort((a, b) => b.counts[what]! - (b.repeated[what] ?? 0) - a.counts[what]! + (a.repeated[what] ?? 0)).slice(0, BUSIEST)
          .map((c) => ({ complex: c.names.size === 1 ? [...c.names][0]! : `${c.complex} (${[...c.names].sort().map((x) => x.slice(c.complex.length).replace(/[()\s]/g, "") || x).join(", ")})`, where: c.where, contracts: c.counts[what], ...(sale ? (c.bodies > 0 ? { bought_by_company_or_public_body: c.bodies } : {}) : { repeated: c.repeated[what] ?? 0, renewed: c.renewed[what] ?? 0 }) }));
        const tally = async (region: string, month: string, district: string): Promise<{ n: number; cancelled: number; won: number; jeonse: number; bodies: number; bodiesWon: number; twice: number }> => {
          const out = { n: 0, cancelled: 0, won: 0, jeonse: 0, bodies: 0, bodiesWon: 0, twice: 0 }, leases: Obj[] = [];
          for (let page = 1, read = 0; failed === undefined; page++) {
            const env = await ctx.get("datagokr", RTMS[sale ? "sale" : "rent"], { params: { _type: "json", LAWD_CD: region, DEAL_YMD: month, numOfRows: String(PAGE_ROWS), pageNo: String(page) } });
            if (!env.ok) { failed ??= env; break; }
            last = env;
            const body = obj(obj(obj(env.data)?.response)?.body), item = obj(body?.items)?.item, list = Array.isArray(item) ? item as Obj[] : obj(item) !== undefined ? [obj(item)!] : [];
            for (const r of list) {
              if (String(r.cdealType ?? "").trim() !== "") { out.cancelled++; continue; }
              out.n++; count(r, district);
              if (sale) {
                const won = wonOf(r.dealAmount) || 0, buyer = String(r.buyerGbn ?? "").trim();
                out.won += won;
                if (buyer !== "" && !/^(?:개인|외국인)$/.test(buyer)) { out.bodies++; out.bodiesWon += won; }
              } else { leases.push(r); if (wonOf(r.monthlyRent) === 0) out.jeonse++; }
            }
            read += list.length;
            if (list.length === 0 || read >= Number(body?.totalCount ?? 0)) break;
          }
          out.twice = repeats(leases);
          return out;
        };
        const jobs = places.flatMap((p) => months.map((m) => ({ p, m }))), counts: Array<Awaited<ReturnType<typeof tally>>> = [];
        for (let i = 0; i < jobs.length && failed === undefined; i += DISTRICTS_AT_ONCE) counts.push(...await Promise.all(jobs.slice(i, i + DISTRICTS_AT_ONCE).map(({ p, m }) => tally(p.code, m, p.name))));
        if (failed !== undefined || last === undefined) return failed ?? { ok: false, cause: "upstream_error", error: "data.go.kr gave no answer." };
        const now = Date.now();
        const by_month = months.map((month, i) => {
          const of = counts.filter((_, j) => j % months.length === i), sum = (k: "n" | "cancelled" | "won" | "jeonse" | "bodies" | "bodiesWon" | "twice"): number => of.reduce((a, c) => a + c[k], 0), n = sum("n"), bodies = sum("bodies");
          const closes = Date.UTC(Number(month.slice(0, 4)), Number(month.slice(4)), 0) + (REPORT_DAYS + 1) * DAY;
          return { month, contracts: n, ...(sale ? { mean_price_man_won: n > 0 ? Math.round(sum("won") / n) : null,
            ...(bodies > 0 ? { bought_by_company_or_public_body: bodies, mean_price_man_won_without_them: n > bodies ? Math.round((sum("won") - sum("bodiesWon")) / (n - bodies)) : null } : {}), cancelled: sum("cancelled") } : { jeonse: sum("jeonse"), monthly_rent: n - sum("jeonse"), repeated: sum("twice") }),
            ...(closes > now ? { still_open_until: new Date(closes - DAY).toISOString().slice(0, 10) } : {}) };
        });
        const by_district = places.map((p, k) => ({ code: p.code, district: places.every((x) => x.province === p.province) ? p.name : `${p.province} ${p.name}`, ...Object.fromEntries(months.map((m, i) => [`m${m}`, counts[k * months.length + i]!.n])) }))
          .sort((a, b) => Number((b as Obj)[`m${months.at(-1)}`]) - Number((a as Obj)[`m${months.at(-1)}`]));
        const open = by_month.filter((m) => "still_open_until" in m).map((m) => m.month);
        // One public body that buys a building whole (132 studios of one address in a day) makes a district look busy and cheap.
        const whole = (by_month as Obj[]).filter((m) => Number(m.bought_by_company_or_public_body ?? 0) >= BODIES_SAID * Number(m.contracts)).map((m) => `${m.month}: ${m.bought_by_company_or_public_body} of ${m.contracts}`);
        const notes = [`${sale ? "Sales" : "Rents"} of ${places.length} district${places.length === 1 ? "" : "s"} by the month of the contract, cancelled ones left out`,
          ...(!sale && by_month.some((m) => Number((m as Obj).repeated) > 0) ? ["repeated: of those contracts, how many are the same lease listed once more by the ministry (same home size, floor, day, deposit and rent); contracts minus repeated is nearer to the leases really made"] : []),
          `busiest: the ${BUSIEST} complexes with the most contracts from ${from} to ${to}${sale ? ([...by.values()].some((c) => c.bodies > 0) ? ". bought_by_company_or_public_body: one with a great many was bought whole, by LH and the like: say so, and rank the others too" : "") : ", in the order of contracts minus repeated (repeated as above: some may be two homes let on the same terms on one day, so the true number lies between the two); renewed: how many of the contracts are renewals"}. The ministry writes some complexes under several names (성산시영(대우), 성산시영(유원)): add those up where the user means all of it`,
          ...(open.length > 0 ? [`A contract is reported within ${REPORT_DAYS} days, so ${open.join(" and ")} will still grow: say so, and do not call a smaller number there a fall in sales`] : []),
          ...(whole.length > 0 ? [`${whole.join(", ")} contracts were bought by a company or a public body, often a building bought whole: say so, and compare the months without them`] : [])];
        return { ...last, params: { region: asked, from, to, kind: v.value.kind }, data: { by_month, by_district, busiest: sale ? { sale: busiestOf("sale") } : { jeonse: busiestOf("jeonse"), monthly_rent: busiestOf("monthly_rent") } }, note: notes.join(". ") };
      },
    },
    rent_yield: {
      description: "월세 수익률: which 오피스텔 or 아파트 of a district give the most rent for their price, or what one building gives: \"관악구 오피스텔 수익률 높은 곳\", \"월세 놓기 좋은 1억대 오피스텔\". From the ministry's sales and new 월세 contracts of the last 12 months, by building and size.",
      input: RENT_YIELD, effect: "read", handler: withDong(rentYield),
    },
    apt_moves: {
      description: "Apartment complexes of a district or city whose price rose or fell most over a period, from every contract in the ministry's records: 올해 가장 많이 오른 아파트, 1년간 많이 떨어진 34평, 전세가 많이 오른 단지. The median of the first months against that of the last, by complex and size, with the number of contracts. The last month against the one before: asil_price_moves; against the highest price ever: asil_below_peak.",
      input: APT_MOVES, effect: "read", handler: withDong(aptMoves),
    },
    benefits: {
      description: "Government benefits in Korea a person may get, by who they are: 정부 지원금, 정부 혜택, 받을 수 있는 지원금, 청년 월세 지원, 출산 지원금, 소상공인 지원. From the government's own list of public services (행정안전부 정부24 공공서비스), national and, with region, a city's or district's own. Give age and who (직장인, 구직자, 1인가구, 무주택 …), words to narrow it (월세, 취업). data: fit (how many), list {name, what, who, gives, apply_by, office, url}, those meant for such a person first.",
      input: BENEFITS_INPUT, handler: benefits,
    },
    home_deals: {
      description: "What villas (빌라, 연립, 다세대), officetels (오피스텔), houses (단독, 다가구) and 분양권·입주권 were really let or sold for in a district or one dong of it: 빌라 전세 시세, 빌라 월세, 오피스텔 전세·월세·매매 실거래가, 원룸 보증금, 분양권 실거래가 (전매, 프리미엄). From the ministry's contracts (국토교통부 실거래가), the last three months unless from and to are given. data: jeonse {contracts, mean_man_won, median_man_won, lowest_man_won, highest_man_won} and monthly_rent {contracts, means, medians, small_deposit: the usual 월세 without 반전세}, or sale {...}; rows: every contract, newest first. Prices are in 만원 (20000 = 2억원).",
      input: HOMES,
      async handler(args, ctx) {
        const here = await dongOf(ctx, args); if (isEnv(here)) return here;
        const v = validateInput(HOMES, here);
        if (!v.ok) return { ok: false, cause: "bad_request", error: v.errors.join("; ") };
        const right = v.value.home === "presale_right";
        const sale = right || v.value.kind === "sale", dong = String(v.value.dong ?? "").trim(), today = ymd(Date.now() + 9 * 36e5).slice(0, 6);
        const to = v.value.to === undefined || String(v.value.to) > today ? today : String(v.value.to);
        const from = v.value.from === undefined ? threeBack(to, Date.now()) : String(v.value.from);
        const months = [from, to].every((m) => Number(m.slice(4)) >= 1 && Number(m.slice(4)) <= 12) ? monthsOf(from, to) : [];
        if (months.length === 0) return { ok: false, cause: "bad_request", error: `from (${from}) must be a month (YYYYMM) not after to (${to}).` };
        if (months.length > MOST_MONTHS) return tooLong(months);
        const service = `RTMSDataSvc${HOME_RECORDS[v.value.home as keyof typeof HOME_RECORDS]}${sale ? (v.value.home === "villa" ? "Trade2" : "Trade") : "Rent"}`;   // RHTrade without the 2 answers 30 (not approved) to a key that is approved
        return oneDistrict(async ({ region }) => {
          let last: Envelope | undefined, failed: Envelope | undefined;
          const all: Obj[] = [];
          const month = async (m: string): Promise<void> => {
            for (let page = 1, read = 0; failed === undefined; page++) {
              const env = await ctx.get("datagokr", `/1613000/${service}/get${service}`, { params: { _type: "json", LAWD_CD: String(region), DEAL_YMD: m, numOfRows: String(PAGE_ROWS), pageNo: String(page) } });
              if (!env.ok) { failed ??= env; return; }
              last = env;
              const body = obj(obj(obj(env.data)?.response)?.body), item = obj(body?.items)?.item, list = Array.isArray(item) ? item as Obj[] : obj(item) !== undefined ? [obj(item)!] : [];
              all.push(...list); read += list.length;
              if (list.length === 0 || read >= Number(body?.totalCount ?? 0)) return;
            }
          };
          for (let i = 0; i < months.length && failed === undefined; i += AT_ONCE) await Promise.all(months.slice(i, i + AT_ONCE).map(month));
          // The key's owner must ask for this service; until then Naver and KB have one building at a time.
          if (failed !== undefined && sale && v.value.home === "villa" && /not approved for this service/.test(String(failed.error))) return { ...failed, next_steps: [`매매 of 빌라 in the whole 동 without that key: disco_sales({"region": "${v.value.region}${dong ? ` ${dong}` : " <동>"}", "kinds": ["빌라"]})`, `One building's 매매: naverland_search({"keyword": "${dong || "<동>"} <name of the building>"}), then naverland_villa({"complex": <complexNumber>}) for every trade there, and with "nearby": "매매" those of like 빌라 around it; kbland_search and kbland_villa for KB's price of each home.`, `빌라 for sale there now: naverland_area_listings({"near": "${dong || String(v.value.region)}", "kinds": ["빌라"], "trade": ["A1"]})`] };
          if (failed !== undefined || last === undefined) return failed ?? { ok: false, cause: "upstream_error", error: "data.go.kr gave no answer." };
          const house = v.value.home === "house", low = Number(v.value.area_from ?? 0), high = Number(v.value.area_to ?? Infinity), size = (r: Obj): number => Number(r.excluUseAr ?? r.totalFloorAr);
          const here = all.filter((r) => (dong === "" || inDong(String(r.umdNm ?? ""), dong)) && (low === 0 && high === Infinity || (size(r) >= low && size(r) <= high))), kept = here.filter((r) => String(r.cdealType ?? "").trim() === "");
          const text = (x: unknown): string | undefined => String(x ?? "").trim() || undefined, two = (x: unknown): string => String(x).padStart(2, "0");
          // A 단독주택 is bought for its land; a 빌라 has a share of it.
          const landOf = (r: Obj): number | undefined => Number(r.plottageAr ?? r.landAr) || undefined, perLand = (r: Obj): number | undefined => { const land = landOf(r); return land === undefined ? undefined : Math.round(wonOf(r.dealAmount) / (land / 3.305785)); };
          const rows = kept.map((r) => ({ date: `${String(r.dealYear)}-${two(r.dealMonth)}-${two(r.dealDay)}`, dong: text(r.umdNm), name: text(r.mhouseNm ?? r.offiNm ?? r.aptNm ?? r.houseType), jibun: text(r.jibun), area_m2: r.excluUseAr ?? r.totalFloorAr, floor: r.floor, built: text(r.buildYear),
            ...(sale ? { land_m2: landOf(r), price_man_won: wonOf(r.dealAmount), ...(house ? { per_land_pyeong_man_won: perLand(r) } : {}), ...(right ? { direct: r.dealingGbn === "직거래", what: text(r.ownershipGbn) } : {}) } : { deposit_man_won: wonOf(r.deposit), rent_man_won: wonOf(r.monthlyRent), contract: text(r.contractType) }) }))
            .sort((x, y) => (x.date < y.date ? 1 : x.date > y.date ? -1 : 0));
          // A mean over every new complex of a district says little: each complex and size has its own.
          const groups = new Map<string, number[]>(); if (right) for (const r of rows as Array<{ name?: string; area_m2: unknown; price_man_won: number }>) { const k = `${r.name ?? ""}|${Math.floor(Number(r.area_m2))}`; groups.set(k, [...(groups.get(k) ?? []), r.price_man_won]); }
          const byComplex = [...groups].map(([k, l]) => ({ name: k.split("|")[0], "exclusive_㎡": Number(k.split("|")[1]), contracts: l.length, median_man_won: median(l), lowest_man_won: Math.min(...l), highest_man_won: Math.max(...l) })).sort((x, y) => y.contracts - x.contracts).slice(0, 40);
          const lets = rows as Array<{ deposit_man_won: number; rent_man_won: number }>, monthly = lets.filter((r) => r.rent_man_won > 0), small = monthly.filter((r) => r.deposit_man_won <= SMALL_DEPOSIT * r.rent_man_won);
          const medians = (l: typeof lets): Obj => ({ median_deposit_man_won: median(l.map((r) => r.deposit_man_won)), median_rent_man_won: median(l.map((r) => r.rent_man_won)) });
          const byLand = sale && house ? kept.map(perLand).filter((n): n is number => n !== undefined) : [];
          const summary = sale ? { sale: { ...priced((rows as Array<{ price_man_won: number }>).map((r) => r.price_man_won)), ...(byLand.length > 0 ? { median_per_land_pyeong_man_won: median(byLand) } : {}) }, ...(right ? { by_complex: byComplex } : {}) }
            : { jeonse: priced(lets.filter((r) => !(r.rent_man_won > 0)).map((r) => r.deposit_man_won)), monthly_rent: { contracts: monthly.length, ...(monthly.length > 0 ? { mean_deposit_man_won: mean(monthly.map((r) => r.deposit_man_won)), mean_rent_man_won: mean(monthly.map((r) => r.rent_man_won)), ...medians(monthly),
              ...(small.length > 0 ? { small_deposit: { contracts: small.length, ...medians(small) } } : {}) } : {}) } };
          const dongs = [...new Set(all.map((r) => String(r.umdNm ?? "").trim()))].filter(Boolean).sort();
          const notes = [`Contracts of ${months.length === 1 ? from : `${from} to ${to}`}, homes ${low === 0 && high === Infinity ? "of every size and age together (area_from and area_to keep to a size)" : "of the asked size"}, so say the period and the number of contracts with a mean`,
            ...(small.length > 0 ? [`For the usual 월세 quote monthly_rent.small_deposit (deposit up to ${SMALL_DEPOSIT} months of rent); the means of monthly_rent also hold lets with a large deposit and a small rent (반전세)`] : []),
            ...(!sale && !house && repeats(kept) > 0 ? [`${repeats(kept)} of these ${kept.length} contracts repeat another one (same building, day, floor, size, deposit and rent): most likely one lease the ministry lists twice, so the counts are that much too high`] : []),
            ...(right ? ["these are sales: a 분양권 is never let (전세 and 월세 of a new apartment: datagokr_apt_rents). 분양권 and 입주권 of apartments not registered yet: quote by_complex (a complex and size), not the mean of the district. direct is 직거래, often between relatives and lower. Once a complex is registered its sales are in datagokr_apt_trades. What it was offered for: applyhome_results({\"name\": \"<name>\"})"] : []),
            ...(house && sale && kept.length > 0 ? ["area_m2 is the floor area of the whole house (연면적), land_m2 its plot (대지면적), and per_land_pyeong_man_won the price for each 평 of the plot, as 단독 and 다가구 are compared"] : []),
            ...(here.length > kept.length ? [`${here.length - kept.length} cancelled afterwards are left out`] : []),
            ...(dong !== "" && here.length === 0 ? [`No such contract in "${dong}"; there are contracts in: ${dongs.join(", ") || "none"}`] : []),
            ...(to === today ? [`Contracts are reported within ${REPORT_DAYS} days, so the last month will still grow`] : [])];
          return { ...last, params: { region, home: v.value.home, kind: sale ? "sale" : "rent", ...(dong !== "" ? { dong } : {}), from, to }, data: { ...summary, rows }, note: notes.join(". ") };
        }, { region: v.value.region });
      },
    },
    land_trades: {
      description: "Every sale of land (토지, 땅, 농지, 임야, 대지) in a district from the ministry's contracts (국토교통부 토지 매매 실거래가): 토지 실거래가, 평당 땅값, by 지목 and 용도지역. The last three months unless from and to are given. data: summary {contracts, median_per_pyeong_man_won, by_jimok, by_zone}, rows newest first. Lot numbers are masked (6**): valuemap_trades has them, but not every sale. Prices are in 만원.",
      input: LANDS,
      async handler(args, ctx) {
        const here = await dongOf(ctx, args); if (isEnv(here)) return here;
        const v = validateInput(LANDS, here);
        if (!v.ok) return { ok: false, cause: "bad_request", error: v.errors.join("; ") };
        const a = v.value as { region: string; dong?: string; from?: string; to?: string; jimok?: string; zone?: string; area_from?: number; area_to?: number; shares: boolean };
        if (a.jimok !== undefined) a.jimok = JIMOK_SAID[a.jimok.trim()] ?? a.jimok.trim();
        if (a.zone !== undefined && /그린벨트|GB/i.test(a.zone)) a.zone = "개발제한구역";
        const dong = String(a.dong ?? "").trim().replace(/\s+/g, " "), today = ymd((ctx.now?.() ?? Date.now()) + 9 * 36e5).slice(0, 6), to = a.to === undefined || a.to > today ? today : a.to;
        const from = a.from ?? threeBack(to, ctx.now?.() ?? Date.now());
        const months = [from, to].every((m) => Number(m.slice(4)) >= 1 && Number(m.slice(4)) <= 12) ? monthsOf(from, to) : [];
        if (months.length === 0) return { ok: false, cause: "bad_request", error: `from (${from}) must be a month (YYYYMM) not after to (${to}).` };
        if (months.length > MOST_MONTHS) return tooLong(months);
        return oneDistrict(async ({ region }) => {
          const { last, failed, all } = await salesOf(ctx, LAND_TRADE, String(region), months);
          if (failed !== undefined && /not approved for this service/.test(String(failed.error))) return { ...failed, next_steps: ["The owner of the data.go.kr key asks for it once, free and approved at once: data.go.kr, \"국토교통부_토지 매매 실거래가 자료\", 활용신청.", `Without it: valuemap_trades({"region": "${a.region}${dong ? ` ${dong}` : ""}", "kinds": ["토지"]}) has most of the sales, with their lot numbers.`] };
          if (failed !== undefined || last === undefined) return failed ?? { ok: false, cause: "upstream_error", error: "data.go.kr gave no answer." };
          const text = (x: unknown): string => String(x ?? "").trim(), two = (x: unknown): string => String(x).padStart(2, "0"), bare = (x: string): string => x.replace(/지역$|\s/g, "");
          const at = all.filter((r) => dong === "" || inDong(text(r.umdNm), dong));
          const fits = at.filter((r) => (a.jimok === undefined || text(r.jimok) === a.jimok) && (a.zone === undefined || bare(text(r.landUse)).includes(bare(a.zone))) && Number(r.dealArea) >= (a.area_from ?? 0) && Number(r.dealArea) <= (a.area_to ?? Infinity));
          const live = fits.filter((r) => text(r.cdealType) === ""), share = (r: Obj): boolean => text(r.shareDealingType) !== "", kept = a.shares ? live : live.filter((r) => !share(r));
          const per = (r: Obj): number => Math.round(wonOf(r.dealAmount) / (Number(r.dealArea) / 3.305785) * 10) / 10;
          const rows = kept.map((r) => ({ date: `${String(r.dealYear)}-${two(r.dealMonth)}-${two(r.dealDay)}`, dong: text(r.umdNm), jibun: text(r.jibun) || undefined, jimok: text(r.jimok) || undefined, zone: text(r.landUse) || undefined, area_m2: Number(r.dealArea), price_man_won: wonOf(r.dealAmount), per_pyeong_man_won: per(r), ...(share(r) ? { share: true } : {}), through: text(r.dealingGbn) || undefined }))
            .sort((x, y) => (x.date < y.date ? 1 : x.date > y.date ? -1 : 0));
          const by = (k: "jimok" | "zone"): Obj[] => [...new Set(rows.map((r) => r[k]))].map((v) => {
            const own = rows.filter((r) => r[k] === v), agents = own.filter((r) => r.through === "중개거래");
            return { [k]: v ?? "", contracts: own.length, median_per_pyeong_man_won: median(own.map((r) => r.per_pyeong_man_won)), by_agent: agents.length, ...(agents.length > 0 && agents.length < own.length ? { median_by_agent: median(agents.map((r) => r.per_pyeong_man_won)) } : {}) };
          }).sort((x, y) => Number(y.contracts) - Number(x.contracts));
          const dongs = [...new Set(all.map((r) => text(r.umdNm)))].filter(Boolean).sort(), shares = live.filter(share).length;
          const notes = [`Land sold ${months.length === 1 ? `in ${from}` : `from ${from} to ${to}`}. Land differs too much for a mean of all: compare the same 지목 and 용도지역. by_agent counts 중개거래: the others are 직거래, often between people who know each other`,
            ...(shares > 0 && !a.shares ? [`${shares} sales of a share of a lot (지분) are left out; shares: true adds them`] : []),
            ...(fits.length > live.length ? [`${fits.length - live.length} cancelled afterwards are left out`] : []),
            ...(dong !== "" && at.length === 0 ? [`No land sale in "${dong}"; there are sales in: ${dongs.slice(0, 80).join(", ") || "none"}`] : []),
            ...(at.length > 0 && fits.length === 0 ? [`None of the ${at.length} fit; 지목 there: ${[...new Set(at.map((r) => text(r.jimok)))].join(", ")}; 용도지역: ${[...new Set(at.map((r) => text(r.landUse)))].join(", ")}`] : []),
            ...(to === today ? [`Contracts are reported within ${REPORT_DAYS} days, so the last month will still grow`] : [])];
          return { ...last, params: { region, ...(dong !== "" ? { dong } : {}), from, to }, data: { summary: { contracts: rows.length, ...(rows.length > 0 ? { median_per_pyeong_man_won: median(rows.map((r) => r.per_pyeong_man_won)), by_jimok: by("jimok"), by_zone: by("zone") } : {}) }, rows }, note: notes.join(". ") };
        }, { region: a.region });
      },
    },
    shop_trades: {
      description: "Every sale of shops, offices and commercial buildings (상가, 사무실, 구분상가, 꼬마빌딩), or of factories and warehouses (공장, 창고, 지식산업센터), in a district from the ministry's contracts (국토교통부 상업업무용·공장창고 매매 실거래가). The last three months unless from and to are given. data: summary {unit, whole: contracts, median price and median per 평 of the floor area}, rows newest first. Not what they are let for: the ministry has no 상가 월세; naverland_area_listings has asking rents. Prices are in 만원.",
      input: SHOPS,
      async handler(args, ctx) {
        const here = await dongOf(ctx, args); if (isEnv(here)) return here;
        const v = validateInput(SHOPS, here);
        if (!v.ok) return { ok: false, cause: "bad_request", error: v.errors.join("; ") };
        const a = v.value as { region: string; dong?: string; from?: string; to?: string; kind: keyof typeof SHOP_KINDS; part: string; use?: string; floor?: number; area_from?: number; area_to?: number; shares: boolean };
        const dong = String(a.dong ?? "").trim().replace(/\s+/g, " "), today = ymd((ctx.now?.() ?? Date.now()) + 9 * 36e5).slice(0, 6), to = a.to === undefined || a.to > today ? today : a.to;
        const from = a.from ?? threeBack(to, ctx.now?.() ?? Date.now());
        const months = [from, to].every((m) => Number(m.slice(4)) >= 1 && Number(m.slice(4)) <= 12) ? monthsOf(from, to) : [];
        if (months.length === 0) return { ok: false, cause: "bad_request", error: `from (${from}) must be a month (YYYYMM) not after to (${to}).` };
        if (months.length > MOST_MONTHS) return tooLong(months);
        return oneDistrict(async ({ region }) => {
          const { last, failed, all } = await salesOf(ctx, SHOP_KINDS[a.kind], String(region), months);
          if (failed !== undefined && /not approved for this service/.test(String(failed.error))) return { ...failed, next_steps: [`The owner of the data.go.kr key asks for it once, free: data.go.kr, "국토교통부_${a.kind === "shop" ? "상업업무용 부동산" : "공장 및 창고 등 부동산"} 매매 실거래가 자료", 활용신청.`, `Without it: valuemap_trades({"region": "${a.region}${dong ? ` ${dong}` : ""}", "kinds": ["${a.kind === "shop" ? "상가" : "공장창고"}"]}) has one sale for each lot.`] };
          if (failed !== undefined || last === undefined) return failed ?? { ok: false, cause: "upstream_error", error: "data.go.kr gave no answer." };
          const text = (x: unknown): string => String(x ?? "").trim(), two = (x: unknown): string => String(x).padStart(2, "0"), num = (x: unknown): number | undefined => (Number(text(x)) > 0 ? Number(text(x)) : undefined);
          const at = all.filter((r) => dong === "" || inDong(text(r.umdNm), dong)), unit = (r: Obj): boolean => text(r.buildingType) === "집합";
          const fits = at.filter((r) => (a.part === "all" || unit(r) === (a.part === "unit")) && (a.use === undefined || text(r.buildingUse).replace(/\s/g, "").includes(a.use.replace(/\s/g, ""))) && (a.floor === undefined || Number(text(r.floor) || NaN) === a.floor) && (num(r.buildingAr) ?? 0) >= (a.area_from ?? 0) && (num(r.buildingAr) ?? 0) <= (a.area_to ?? Infinity));
          const live = fits.filter((r) => text(r.cdealType) === ""), share = (r: Obj): boolean => text(r.shareDealingType) !== "", kept = a.shares ? live : live.filter((r) => !share(r));
          const per = (r: Obj, k: string): number | undefined => { const m2 = num(r[k]); return m2 === undefined ? undefined : Math.round(wonOf(r.dealAmount) / (m2 / 3.305785)); };
          const rows = kept.map((r) => ({ date: `${String(r.dealYear)}-${two(r.dealMonth)}-${two(r.dealDay)}`, dong: text(r.umdNm), jibun: text(r.jibun) || undefined, part: unit(r) ? "unit" : "whole", use: text(r.buildingUse) || undefined, floor: text(r.floor) === "" ? undefined : Number(r.floor), floor_area_m2: num(r.buildingAr), land_m2: num(r.plottageAr), built: text(r.buildYear) || undefined, zone: text(r.landUse) || undefined, price_man_won: wonOf(r.dealAmount), per_pyeong_man_won: per(r, "buildingAr"), ...(unit(r) ? {} : { per_land_pyeong_man_won: per(r, "plottageAr") }), ...(share(r) ? { share: true } : {}), through: text(r.dealingGbn) || undefined }))
            .sort((x, y) => (x.date < y.date ? 1 : x.date > y.date ? -1 : 0));
          const sum = (part: string): Obj | undefined => {
            const own = rows.filter((r) => r.part === part), of = (k: "per_pyeong_man_won" | "per_land_pyeong_man_won"): number[] => own.flatMap((r) => { const n = (r as Obj)[k]; return typeof n === "number" ? [n] : []; }), land = of("per_land_pyeong_man_won"), floor = of("per_pyeong_man_won");
            return own.length === 0 ? undefined : { contracts: own.length, median_man_won: median(own.map((r) => r.price_man_won)), ...(floor.length > 0 ? { median_per_pyeong_man_won: median(floor) } : {}), ...(land.length > 0 ? { median_per_land_pyeong_man_won: median(land) } : {}) };
          };
          const units = sum("unit"), wholes = sum("whole"), shares = live.filter(share).length, dongs = [...new Set(all.map((r) => text(r.umdNm)))].filter(Boolean).sort();
          const notes = [`${a.kind === "shop" ? "Shops, offices and commercial buildings" : "Factories and warehouses"} sold ${months.length === 1 ? `in ${from}` : `from ${from} to ${to}`}; per_pyeong is for a 평 of the floor area (a unit: 전용면적), per_land_pyeong of the land${a.kind === "shop" && units !== undefined ? ". A 1층 shop costs much more than the floors above, so compare the same floor" : ""}`,
            // 향남읍, October to December 2026: 11 here, and 7 more that 밸류맵 calls 공장 stood among the shops as 제2종근린생활시설.
            ...(a.kind === "factory" ? ['small factories (제조장) are often registered as 제2종근린생활시설 and are NOT in this list but among the shops: the same call with "kind": "shop", "part": "whole"; do not say the ministry has no such sale before looking there'] : []),
            ...(a.floor !== undefined && at.some((r) => unit(r) && text(r.floor) === "") ? [`${at.filter((r) => unit(r) && text(r.floor) === "").length} units have no floor in the ministry's list and are not here`] : []),
            ...(wholes !== undefined ? ["The lot number of a whole building is masked (3**): valuemap_trades has it"] : []),
            ...(shares > 0 && !a.shares ? [`${shares} sales of a share (지분) are left out; shares: true adds them`] : []),
            ...(fits.length > live.length ? [`${fits.length - live.length} cancelled afterwards are left out`] : []),
            ...(dong !== "" && at.length === 0 ? [`No such sale in "${dong}"; there are sales in: ${dongs.slice(0, 80).join(", ") || "none"}`] : []),
            ...(at.length > 0 && fits.length === 0 ? [`None of the ${at.length} fit; 용도 there: ${[...new Set(at.map((r) => text(r.buildingUse)))].filter(Boolean).join(", ")}`] : []),
            ...(to === today ? [`Contracts are reported within ${REPORT_DAYS} days, so the last month will still grow`] : [])];
          return { ...last, params: { region, ...(dong !== "" ? { dong } : {}), from, to }, data: { summary: { contracts: rows.length, ...(units !== undefined ? { unit: units } : {}), ...(wholes !== undefined ? { whole: wholes } : {}) }, rows }, note: notes.join(". ") };
        }, { region: a.region });
      },
    },
    stock_movers: {
      description: "The Korean stocks that rose or fell most over a period (last week, this month, since a date): 기간 등락률 순위, 많이 오른/내린 종목, 상승률·하락률 상위. Compares every KOSPI, KOSDAQ and KONEX stock's close of the trading day before `from` with that of `to`, so no price lists need reading. Splits and bonus issues are allowed for. A year takes about half a minute; up to three years. One call covers the period: rankings of its parts cannot be put together. The largest turnover (거래대금) over a period is another tool: datagokr_stock_price with where {\"group_by\": \"itmsNm sum trPrc\"}. Data appears one business day later; for today's movers use a broker's ranking (kis_ranking).",
      input: MOVERS,
      async handler(args, ctx) {
        const v = validateInput(MOVERS, args);
        if (!v.ok) return { ok: false, cause: "bad_request", error: v.errors.join("; ") };
        const from = String(v.value.from), today = ymd(Date.now() + 9 * 36e5), to = v.value.to === undefined || String(v.value.to) > today ? today : String(v.value.to);
        if (Number.isNaN(time(from)) || Number.isNaN(time(to)) || from > to) return { ok: false, cause: "bad_request", error: `from (${from}) must be a day not after to (${to}).` };
        const weekdays = (first: number, last: number): string[] => Array.from({ length: Math.round((last - first) / DAY) + 1 }, (_, i) => first + i * DAY).filter((t) => ![0, 6].includes(new Date(t).getUTCDay())).map(ymd);
        const period = weekdays(time(from), time(to));
        if (period.length > LONGEST) return { ok: false, cause: "bad_request", error: `${from} to ${to} is longer than this ranking can cover (about three years).`, next_steps: ["Call again with a later from."] };
        let last: Envelope | undefined, failed: Envelope | undefined;
        /** All stocks of a day; none on a holiday. */
        const closes = async (day: string): Promise<Obj[]> => {
          const env = await ctx.get("datagokr", PRICES, { params: { resultType: "json", basDt: day, numOfRows: String(WHOLE_MARKET), pageNo: "1" } });
          if (!env.ok) { failed ??= env; return []; }
          const body = obj(obj(obj(env.data)?.response)?.body), item = obj(body?.items)?.item, list = Array.isArray(item) ? item as Obj[] : [];
          if (list.length < Number(body?.totalCount)) failed ??= { ok: false, cause: "upstream_error", error: `data.go.kr gave ${list.length} of ${String(body?.totalCount)} stocks for ${day}, so no ranking can be made.` };
          last = env;
          // Only what the ranking needs: a quarter is 200,000 rows.
          return list.map(({ srtnCd, itmsNm, mrktCtg, clpr, vs, mrktTotAmt, lstgStCnt }) => ({ srtnCd, itmsNm, mrktCtg, clpr, vs, mrktTotAmt, lstgStCnt }));
        };
        /** The last trading day before a day: back over holidays (the longest are about ten days). */
        const dayBefore = async (first: string): Promise<{ day: string; list: Obj[] }> => {
          let day = "", list: Obj[] = [];
          for (day of weekdays(time(first) - 14 * DAY, time(first) - DAY).reverse()) if ((list = await closes(day)).length > 0 || failed !== undefined) break;
          return { day, list };
        };
        const { day: baseDay, list: base } = await dayBefore(from);
        const long = period.length > MOST_DAYS, read = long ? period.slice(-RECENT_DAYS) : period, middle = long && failed === undefined ? (await dayBefore(read[0]!)).list : [];
        const lists: Obj[][] = [];
        for (let i = 0; i < read.length && failed === undefined; i += AT_ONCE) lists.push(...await Promise.all(read.slice(i, i + AT_ONCE).map(closes)));
        if (failed !== undefined) return failed;
        const traded = read.filter((_, i) => lists[i]!.length > 0), lastDay = traded.at(-1);
        if (base.length === 0 || lastDay === undefined || last === undefined) return { ok: false, cause: "bad_request", error: `No closing prices ${base.length === 0 ? `in the two weeks before ${from}` : `from ${from} to ${to}`}: holidays, or not published yet (they appear one business day later).` };
        const days = lists.filter((l) => l.length > 0), wanted = { market: String(v.value.market), order: String(v.value.order), count: Math.min(200, Math.max(1, Number(v.value.count))) };
        let grown: Map<string, number> | undefined;
        if (long) {
          const o = overLong(base, middle, days, wanted), all = o.grown;
          const one = async (code: string): Promise<void> => {
            const env = await ctx.get("datagokr", PRICES, { params: { resultType: "json", likeSrtnCd: code, beginBasDt: from, endBasDt: ymd(time(lastDay) + DAY), numOfRows: String(WHOLE_MARKET), pageNo: "1" } });
            if (!env.ok) { failed ??= env; return; }
            const item = obj(obj(obj(obj(env.data)?.response)?.body)?.items)?.item, rows = (Array.isArray(item) ? item as Obj[] : obj(item) !== undefined ? [obj(item)!] : []).filter((r) => String(r.srtnCd) === code);
            const factor = grownOver(rows.map((r) => [r])).get(code);
            if (factor !== undefined) all.set(code, factor);
          };
          for (let i = 0; i < o.check.length && failed === undefined; i += AT_ONCE) await Promise.all(o.check.slice(i, i + AT_ONCE).map(one));
          if (failed !== undefined) return failed;
          grown = all;
        }
        const m = movers(base, days, wanted, grown);
        const notes = [
          `Change from the close of ${baseDay} to the close of ${lastDay}, of ${m.compared} stocks`,
          ...(lastDay < to ? [`${to} has no prices (a holiday, or not published yet), so ${lastDay} is the last day`] : []),
          ...(m.adjusted > 0 ? ["adjusted: true marks a stock whose reference price the exchange changed in the period (a split, a bonus or rights issue); its close_before is adjusted to match"] : []),
          ...(m.added > 0 ? [`${m.added} stocks listed since ${baseDay} are not ranked`] : []),
        ];
        return { ...last, params: { from, to: lastDay }, data: m.rows, note: notes.join("; ") };
      },
    },
  },
  around: {
    entry_visa: (run, args) => entryVisa(run, args),
    travel_alert: (run, args, ctx) => travelAlert(run, args, ctx),
    apt_trades: async (run, args, ctx) => notYet(args, ctx) ?? await onlyDistricts(args, ctx, byWhere) ?? fewYet(args, ctx, await oneDistrict(async (a) => alsoRights(a.cancelled === true ? await run(a) : withoutCancelled(await run(a))), args)),
    apt_rents: async (run, args, ctx) => notYet(args, ctx) ?? await onlyDistricts(args, ctx, byWhere) ?? fewYet(args, ctx, listedTwice(await oneDistrict(run, args))),
  },
};
