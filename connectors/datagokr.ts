// datagokr_apt_trades: the ministry keeps a contract that was cancelled afterwards in its list, marked "O". Counted with
// the sales it became the highest price of a month (Mapo, October 2026: 3.4 billion won, cancelled on November 2).
import type { ConnectorModule } from "../src/connectors/api.js";
import { validateInput } from "../src/connectors/input.js";
import type { InputField } from "../src/connectors/schema.js";
import { PART_OF, type Envelope, type PartOf } from "../src/core/types.js";
import { benefits, BENEFITS_INPUT } from "./datagokr-benefits.js";
import { REGIONS, regionsNamed, replaced, type Region } from "./datagokr-regions.js";

type Obj = Record<string, unknown>;
const obj = (v: unknown): Obj | undefined => (typeof v === "object" && v !== null && !Array.isArray(v) ? (v as Obj) : undefined);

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

const called = (r: Region): string => `${r.code} ${r.province.startsWith(r.name) ? r.name : `${r.province} ${r.name}`}`;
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
    return { ok: false, cause: "bad_request", error: `${code} is no district code of today: data.go.kr answers it with no contracts, which does not mean there were none.`,
      next_steps: [now.length > 0 ? `Call again with ${now.map(called).join(" or ")}; today's codes have the earlier months too.` : "Give the district's name instead, such as \"서울 마포구\"."] };
  }
  const found = regionsNamed(asked);
  if (found.length === 1) return run({ ...args, region: found[0]!.code });
  return { ok: false, cause: "bad_request", error: found.length === 0 ? `No district is called "${asked}".` : `"${asked}" stands for ${found.length} districts, and this reads one.`,
    next_steps: found.length === 0 ? ["Give the city or province and the district, such as \"서울 마포구\" or \"성남시 분당구\"."] : [`Choose one: ${found.slice(0, 30).map(called).join(", ")}`, VOLUME_HINT] };
}

const VOLUME: Record<string, InputField> = {
  region: { type: "string", required: true, description: "A province or city (서울, 경기, 부산, 수원시), one district (서울 마포구) or 전국" },
  from: { type: "string", pattern: "^\\d{6}$", description: "First month, YYYYMM. Left out: two months before the last one" },
  to: { type: "string", pattern: "^\\d{6}$", description: "Last month, YYYYMM. Left out: this month" },
  kind: { type: "string", default: "sale", enum: ["sale", "rent"], description: "sale: 매매; rent: 전세 and 월세" },
};
const RTMS = { sale: "/1613000/RTMSDataSvcAptTrade/getRTMSDataSvcAptTrade", rent: "/1613000/RTMSDataSvcAptRent/getRTMSDataSvcAptRent" } as const;
const PAGE_ROWS = 1000, MOST_REQUESTS = 400, REPORT_DAYS = 30, DISTRICTS_AT_ONCE = 8;
const monthsOf = (from: string, to: string): string[] => {
  const out: string[] = [];
  for (let y = Number(from.slice(0, 4)), m = Number(from.slice(4)); y * 100 + m <= Number(to) && out.length < 600; m === 12 ? (y++, m = 1) : m++) out.push(String(y * 100 + m));
  return out;
};
const wonOf = (v: unknown): number => Number(String(v ?? "").replace(/,/g, ""));

const HOMES: Record<string, InputField> = {
  region: { type: "string", required: true, description: "One district: its name (서울 강서구, 성남시 분당구) or its 5-digit code (11500)" },
  home: { type: "string", default: "villa", enum: ["villa", "officetel", "house"], description: "villa: 빌라, 연립, 다세대; officetel: 오피스텔; house: 단독, 다가구, 원룸 건물. Apartments: datagokr_apt_trades, datagokr_apt_rents" },
  kind: { type: "string", default: "rent", enum: ["sale", "rent"], description: "sale: 매매; rent: 전세 and 월세, summed up apart" },
  dong: { type: "string", description: "Only this 법정동, e.g. 화곡동. Left out: the whole district" },
  area_from: { type: "number", description: "Only homes of at least this many m² (exclusive area)" },
  area_to: { type: "number", description: "Only homes of at most this many m². A one-room home (원룸): 33" },
  from: { type: "string", pattern: "^\\d{6}$", description: "First month, YYYYMM. Left out: two months before the last one" },
  to: { type: "string", pattern: "^\\d{6}$", description: "Last month, YYYYMM. Left out: this month" },
};
/** A let whose deposit is at most this many monthly rents is what people call 월세; above it is 반전세. */
const SMALL_DEPOSIT = 24;
const HOME_RECORDS = { villa: "RH", officetel: "Offi", house: "SH" } as const, MOST_MONTHS = 24;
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

export const datagokr: ConnectorModule = {
  tools: {
    apt_volume: {
      description: "How many apartments were sold or let in a whole city, province or district, by month and by district, counted from every contract in the ministry's records (국토교통부 실거래가): 아파트 거래량, 매매 건수, 전월세 건수, 이번 달과 지난달 비교, 거래가 가장 많은 구. One call instead of one for each district; cancelled contracts are left out. by_month: contracts, mean price (만원) for sales, 전세 and 월세 for rents; by_district: the busiest first.",
      input: VOLUME,
      async handler(args, ctx) {
        const v = validateInput(VOLUME, args);
        if (!v.ok) return { ok: false, cause: "bad_request", error: v.errors.join("; ") };
        const asked = String(v.value.region).trim(), code = /^(\d{5})(?:\d{5})?$/.exec(asked)?.[1], sale = v.value.kind === "sale";
        const places = code === undefined ? regionsNamed(asked) : REGIONS.some((r) => r.code === code) ? REGIONS.filter((r) => r.code === code) : replaced(code);
        if (places.length === 0) return { ok: false, cause: "bad_request", error: `No place is called "${asked}".`, next_steps: ["Give a province or city (서울, 경기, 수원시) or a district with its city (서울 마포구)."] };
        const today = ymd(Date.now() + 9 * 36e5).slice(0, 6), back = new Date(Date.UTC(Number(today.slice(0, 4)), Number(today.slice(4)) - 3, 1));
        const to = v.value.to === undefined || String(v.value.to) > today ? today : String(v.value.to), from = v.value.from === undefined ? (to < today ? to : ymd(back.getTime()).slice(0, 6)) : String(v.value.from);
        const months = [from, to].every((m) => Number(m.slice(4)) >= 1 && Number(m.slice(4)) <= 12) ? monthsOf(from, to) : [];
        if (months.length === 0) return { ok: false, cause: "bad_request", error: `from (${from}) must be a month (YYYYMM) not after to (${to}).` };
        if (places.length * months.length > MOST_REQUESTS) return { ok: false, cause: "bad_request", error: `${places.length} districts for ${months.length} months need ${places.length * months.length} requests; one call makes at most ${MOST_REQUESTS}.`, next_steps: [`Ask for at most ${Math.floor(MOST_REQUESTS / places.length)} months at a time, or read the Korea Real Estate Board's monthly statistics: rone_tables({search: "거래현황"}).`] };
        let last: Envelope | undefined, failed: Envelope | undefined;
        const tally = async (region: string, month: string): Promise<{ n: number; cancelled: number; won: number; jeonse: number; bodies: number; bodiesWon: number }> => {
          const out = { n: 0, cancelled: 0, won: 0, jeonse: 0, bodies: 0, bodiesWon: 0 };
          for (let page = 1, read = 0; failed === undefined; page++) {
            const env = await ctx.get("datagokr", RTMS[sale ? "sale" : "rent"], { params: { _type: "json", LAWD_CD: region, DEAL_YMD: month, numOfRows: String(PAGE_ROWS), pageNo: String(page) } });
            if (!env.ok) { failed ??= env; break; }
            last = env;
            const body = obj(obj(obj(env.data)?.response)?.body), item = obj(body?.items)?.item, list = Array.isArray(item) ? item as Obj[] : obj(item) !== undefined ? [obj(item)!] : [];
            for (const r of list) {
              if (String(r.cdealType ?? "").trim() !== "") { out.cancelled++; continue; }
              out.n++;
              if (sale) {
                const won = wonOf(r.dealAmount) || 0, buyer = String(r.buyerGbn ?? "").trim();
                out.won += won;
                if (buyer !== "" && !/^(?:개인|외국인)$/.test(buyer)) { out.bodies++; out.bodiesWon += won; }
              } else if (wonOf(r.monthlyRent) === 0) out.jeonse++;
            }
            read += list.length;
            if (list.length === 0 || read >= Number(body?.totalCount ?? 0)) break;
          }
          return out;
        };
        const jobs = places.flatMap((p) => months.map((m) => ({ p, m }))), counts: Array<Awaited<ReturnType<typeof tally>>> = [];
        for (let i = 0; i < jobs.length && failed === undefined; i += DISTRICTS_AT_ONCE) counts.push(...await Promise.all(jobs.slice(i, i + DISTRICTS_AT_ONCE).map(({ p, m }) => tally(p.code, m))));
        if (failed !== undefined || last === undefined) return failed ?? { ok: false, cause: "upstream_error", error: "data.go.kr gave no answer." };
        const now = Date.now();
        const by_month = months.map((month, i) => {
          const of = counts.filter((_, j) => j % months.length === i), sum = (k: "n" | "cancelled" | "won" | "jeonse" | "bodies" | "bodiesWon"): number => of.reduce((a, c) => a + c[k], 0), n = sum("n"), bodies = sum("bodies");
          const closes = Date.UTC(Number(month.slice(0, 4)), Number(month.slice(4)), 0) + (REPORT_DAYS + 1) * DAY;
          return { month, contracts: n, ...(sale ? { mean_price_man_won: n > 0 ? Math.round(sum("won") / n) : null,
            ...(bodies > 0 ? { bought_by_company_or_public_body: bodies, mean_price_man_won_without_them: n > bodies ? Math.round((sum("won") - sum("bodiesWon")) / (n - bodies)) : null } : {}), cancelled: sum("cancelled") } : { jeonse: sum("jeonse"), monthly_rent: n - sum("jeonse") }),
            ...(closes > now ? { still_open_until: new Date(closes - DAY).toISOString().slice(0, 10) } : {}) };
        });
        const by_district = places.map((p, k) => ({ code: p.code, district: places.every((x) => x.province === p.province) ? p.name : `${p.province} ${p.name}`, ...Object.fromEntries(months.map((m, i) => [`m${m}`, counts[k * months.length + i]!.n])) }))
          .sort((a, b) => Number((b as Obj)[`m${months.at(-1)}`]) - Number((a as Obj)[`m${months.at(-1)}`]));
        const open = by_month.filter((m) => "still_open_until" in m).map((m) => m.month);
        // One public body that buys a building whole (132 studios of one address in a day) makes a district look busy and cheap.
        const whole = (by_month as Obj[]).filter((m) => Number(m.bought_by_company_or_public_body ?? 0) >= BODIES_SAID * Number(m.contracts)).map((m) => `${m.month}: ${m.bought_by_company_or_public_body} of ${m.contracts}`);
        const notes = [`${sale ? "Sales" : "Rents"} of ${places.length} district${places.length === 1 ? "" : "s"} by the month of the contract, cancelled ones left out`,
          ...(open.length > 0 ? [`A contract is reported within ${REPORT_DAYS} days, so ${open.join(" and ")} will still grow: say so, and do not call a smaller number there a fall in sales`] : []),
          ...(whole.length > 0 ? [`${whole.join(", ")} contracts were bought by a company or a public body, often a building bought whole: say so, and compare the months without them`] : [])];
        return { ...last, params: { region: asked, from, to, kind: v.value.kind }, data: { by_month, by_district }, note: notes.join(". ") };
      },
    },
    benefits: {
      description: "Government benefits in Korea a person may get, by who they are: 정부 지원금, 정부 혜택, 받을 수 있는 지원금, 청년 월세 지원, 출산 지원금, 소상공인 지원. From the government's own list of public services (행정안전부 정부24 공공서비스), national and, with region, a city's or district's own. Give age and who (직장인, 구직자, 1인가구, 무주택 …), words to narrow it (월세, 취업). data: fit (how many), list {name, what, who, gives, apply_by, office, url}, those meant for such a person first.",
      input: BENEFITS_INPUT, handler: benefits,
    },
    home_deals: {
      description: "What villas (빌라, 연립, 다세대), officetels (오피스텔) and houses (단독, 다가구) were really let or sold for in a district or one dong of it: 빌라 전세 시세, 빌라 월세, 오피스텔 전세·월세·매매 실거래가, 원룸 보증금. From the ministry's contracts (국토교통부 실거래가), the last three months unless from and to are given. data: jeonse {contracts, mean_man_won, median_man_won, lowest_man_won, highest_man_won} and monthly_rent {contracts, means, medians, small_deposit: the usual 월세 without 반전세}, or sale {...}; rows: every contract, newest first. Prices are in 만원 (20000 = 2억원).",
      input: HOMES,
      async handler(args, ctx) {
        const v = validateInput(HOMES, args);
        if (!v.ok) return { ok: false, cause: "bad_request", error: v.errors.join("; ") };
        const sale = v.value.kind === "sale", dong = String(v.value.dong ?? "").trim(), today = ymd(Date.now() + 9 * 36e5).slice(0, 6);
        const to = v.value.to === undefined || String(v.value.to) > today ? today : String(v.value.to);
        const from = v.value.from === undefined ? ymd(Date.UTC(Number(to.slice(0, 4)), Number(to.slice(4)) - 3, 1)).slice(0, 6) : String(v.value.from);
        const months = [from, to].every((m) => Number(m.slice(4)) >= 1 && Number(m.slice(4)) <= 12) ? monthsOf(from, to) : [];
        if (months.length === 0) return { ok: false, cause: "bad_request", error: `from (${from}) must be a month (YYYYMM) not after to (${to}).` };
        if (months.length > MOST_MONTHS) return { ok: false, cause: "bad_request", error: `${months.length} months are asked; one call reads at most ${MOST_MONTHS}.`, next_steps: ["Call again with a later from."] };
        const service = `RTMSDataSvc${HOME_RECORDS[v.value.home as keyof typeof HOME_RECORDS]}${sale ? "Trade" : "Rent"}`;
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
          if (failed !== undefined || last === undefined) return failed ?? { ok: false, cause: "upstream_error", error: "data.go.kr gave no answer." };
          const low = Number(v.value.area_from ?? 0), high = Number(v.value.area_to ?? Infinity), size = (r: Obj): number => Number(r.excluUseAr ?? r.totalFloorAr);
          const here = all.filter((r) => (dong === "" || String(r.umdNm ?? "").trim() === dong) && (low === 0 && high === Infinity || (size(r) >= low && size(r) <= high))), kept = here.filter((r) => String(r.cdealType ?? "").trim() === "");
          const text = (x: unknown): string | undefined => String(x ?? "").trim() || undefined, two = (x: unknown): string => String(x).padStart(2, "0");
          const rows = kept.map((r) => ({ date: `${String(r.dealYear)}-${two(r.dealMonth)}-${two(r.dealDay)}`, dong: text(r.umdNm), name: text(r.mhouseNm ?? r.offiNm ?? r.houseType), jibun: text(r.jibun), area_m2: r.excluUseAr ?? r.totalFloorAr, floor: r.floor, built: text(r.buildYear),
            ...(sale ? { price_man_won: wonOf(r.dealAmount) } : { deposit_man_won: wonOf(r.deposit), rent_man_won: wonOf(r.monthlyRent), contract: text(r.contractType) }) }))
            .sort((x, y) => (x.date < y.date ? 1 : x.date > y.date ? -1 : 0));
          const lets = rows as Array<{ deposit_man_won: number; rent_man_won: number }>, monthly = lets.filter((r) => r.rent_man_won > 0), small = monthly.filter((r) => r.deposit_man_won <= SMALL_DEPOSIT * r.rent_man_won);
          const medians = (l: typeof lets): Obj => ({ median_deposit_man_won: median(l.map((r) => r.deposit_man_won)), median_rent_man_won: median(l.map((r) => r.rent_man_won)) });
          const summary = sale ? { sale: priced((rows as Array<{ price_man_won: number }>).map((r) => r.price_man_won)) }
            : { jeonse: priced(lets.filter((r) => !(r.rent_man_won > 0)).map((r) => r.deposit_man_won)), monthly_rent: { contracts: monthly.length, ...(monthly.length > 0 ? { mean_deposit_man_won: mean(monthly.map((r) => r.deposit_man_won)), mean_rent_man_won: mean(monthly.map((r) => r.rent_man_won)), ...medians(monthly),
              ...(small.length > 0 ? { small_deposit: { contracts: small.length, ...medians(small) } } : {}) } : {}) } };
          const dongs = [...new Set(all.map((r) => String(r.umdNm ?? "").trim()))].filter(Boolean).sort();
          const notes = [`Contracts of ${months.length === 1 ? from : `${from} to ${to}`}, homes ${low === 0 && high === Infinity ? "of every size and age together (area_from and area_to keep to a size)" : "of the asked size"}, so say the period and the number of contracts with a mean`,
            ...(small.length > 0 ? [`For the usual 월세 quote monthly_rent.small_deposit (deposit up to ${SMALL_DEPOSIT} months of rent); the means of monthly_rent also hold lets with a large deposit and a small rent (반전세)`] : []),
            ...(here.length > kept.length ? [`${here.length - kept.length} cancelled afterwards are left out`] : []),
            ...(dong !== "" && here.length === 0 ? [`No such contract in "${dong}"; there are contracts in: ${dongs.join(", ") || "none"}`] : []),
            ...(to === today ? [`Contracts are reported within ${REPORT_DAYS} days, so the last month will still grow`] : [])];
          return { ...last, params: { region, home: v.value.home, kind: v.value.kind, ...(dong !== "" ? { dong } : {}), from, to }, data: { ...summary, rows }, note: notes.join(". ") };
        }, { region: v.value.region });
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
    apt_trades: (run, args) => oneDistrict(async (a) => (a.cancelled === true ? run(a) : withoutCancelled(await run(a))), args),
    apt_rents: oneDistrict,
  },
};
