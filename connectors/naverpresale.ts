// naverpresale_schedule_list: pre-sales by place, stage, name and month of the subscription. The site's own list comes 20
// at a time in one order, so "which apartments of 경기 take subscriptions in January" was answered from the first 20 of
// 364 and missed one. The address behind its map gives every pre-sale of the country in one request (986 on 2026-12-29),
// each with its stage and its next date; the conditions are applied here.
import { dayOfMonth } from "../src/connectors/dated.js";
import { validateInput } from "../src/connectors/input.js";
import type { ConnectorContext, ConnectorModule } from "../src/connectors/api.js";
import type { InputField } from "../src/connectors/schema.js";
import type { Envelope } from "../src/core/types.js";
import { wonInWords } from "../src/core/amounts.js";
import { isRecord } from "../src/core/util.js";
import { formerlySaid } from "./datagokr-regions.js";

const STAGES = ["분양계획", "청약중", "분양중", "미분양", "임대모집", "입주예정"];
const NOW = STAGES.slice(0, 3);
/** The first two digits of a province's 법정동코드; Gwangju and Jeonnam are one since 2026-07-01. */
const PROVINCE: Readonly<Record<string, string>> = {
  서울: "11", 광주: "12", 전남: "12", 전라남: "12", 전남광주: "12", 부산: "26", 대구: "27", 인천: "28", 대전: "30", 울산: "31", 세종: "36", 경기: "41", 충북: "43", 충청북: "43", 충남: "44", 충청남: "44",
  경북: "47", 경상북: "47", 경남: "48", 경상남: "48", 제주: "50", 강원: "51", 전북: "52", 전라북: "52",
};
const bare = (s: string): string => s.replace(/(?:통합특별|특별자치|특별|광역)?[시도]$/, "");
const INPUT: Record<string, InputField> = {
  region: { type: "string", default: "전국", description: "By name: 전국, 수도권 (서울, 경기, 인천), a province (서울, 경기), or a 시, 구, 동 (성남시, 경기 광주시, 서초구); several with commas" },
  stage: { type: "array", items: { type: "string", enum: STAGES }, words: { 분양예정: "분양계획", 예정: "분양계획", 청약: "청약중", 임대: "임대모집", 입주: "입주예정" }, description: "Left out: 분양계획 (planned), 청약중 and 분양중; with name, every stage" },
  month: { type: "string", description: "YYYY-MM: whose 청약 is in that month (or planned for it)" },
  from: { type: "string", description: "YYYY-MM-DD, instead of month: whose 청약 takes applications on a day from here to `to` (이번 주, 다음 주, 내일)" },
  to: { type: "string", description: "YYYY-MM-DD: the last of those days. Left out: the same day as from" },
  name: { type: "string", description: "Part of the name, e.g. 롯데캐슬" },
  kinds: { type: "array", items: { type: "string", enum: ["아파트", "오피스텔", "도시형생활주택", "상가/업무"] }, words: { 상가: "상가/업무" }, description: "Left out: all. 아파트 includes 주상복합" },
  price_max: { type: "integer", description: "The cheapest home of the pre-sale at most, in 원 (600000000 = 6억)" },
  households_min: { type: "integer", description: "세대수 of the whole complex at least" },
  sort: { type: "string", default: "newest", enum: ["newest", "date", "price_low", "price_high", "households", "popular"], words: { 인기순: "popular", 인기: "popular", hot: "popular", 조회순: "popular", LATEST: "newest", 최신순: "newest", 일정순: "date", PRICE_ASC: "price_low", 낮은가격순: "price_low", PRICE_DESC: "price_high", 높은가격순: "price_high", HOUSE_DESC: "households", 세대수순: "households" }, description: "newest announcement first; date: by the next date (so with month); popular: as Naver ranks them by interest (인기 분양 단지)" },
  size: { type: "integer", default: 30, max: 1000, description: "How many" },
};
const ALL = { top: "124", right: "33", bottom: "132", left: "39", zoom: "13", bclass: "", supp_proc_step: "", supp_sclass: "", schdl_cd: "", bankbook_info: "", brand_cd: "", min_price: "", max_price: "", min_scale: "", max_scale: "", min_house_count: "", max_house_count: "", mvi_ymd: "", bubdong_code: "0000000000", subs_type: "" };

/** Every pre-sale the site has now, or why it could not be read. */
async function everyOne(ctx: ConnectorContext): Promise<{ env: Envelope; rows?: Array<Record<string, unknown>> }> {
  const env = await ctx.get("naverpresale", "/api/map/complex", { method: "POST", body: ALL });
  if (!env.ok) return { env };
  const result = isRecord(env.data) ? env.data.result : undefined, list = isRecord(result) ? result.list : undefined;
  if (!Array.isArray(list)) return { env: { ...env, ok: false, cause: "upstream_error", error: "naverpresale answered without result.list (the site may have changed its answer)." } };
  return { env, rows: list.filter(isRecord) };
}
const price = (v: unknown): number | null => (Number(v) > 1_000_000 ? Number(v) : null);   // 0 and 1 stand for "not yet"
/** 807000000 as people say it; a range when the two differ. */
const priceRead = (low: unknown, high: unknown): string | null => {
  const a = price(low), b = price(high);
  return a === null && b === null ? null : a === null || b === null || a === b ? wonInWords(a ?? b)! : `${wonInWords(a)} ~ ${wonInWords(b)}`;
};
/** One type in words: py_nm "73" is its supply area, and 전용 54㎡ was read as 73. */
function typeRead(r: Record<string, unknown>): Record<string, unknown> {
  const own = Number(r.use_area_size), supply = Number(r.supp_size), sale = price(r.supp_price), deposit = Number(r.deposit_price) || 0, rent = Number(r.month_rent_price) || 0;
  const size = own > 0 ? `전용 ${own}㎡${supply > 0 ? ` (공급 ${supply}㎡, ${Math.round(supply / 3.3058)}평)` : ""}` : undefined;
  const cost = [...(sale !== null ? [`분양가 ${wonInWords(sale)}`] : []), ...(deposit > 0 || rent > 0 ? [`임대 보증금 ${wonInWords(deposit)}, 월 ${wonInWords(rent)}`] : [])].join("; ");
  return { ...(size !== undefined ? { size_read: size } : {}), ...(cost !== "" ? { price_read: cost } : {}), ...r };
}
const event = (r: Record<string, unknown>): { title: string; start: string; end: string } => {
  const s = isRecord(r.schdl_info) ? r.schdl_info : {};
  return { title: String(s.schdl_title ?? ""), start: String(s.start_date ?? ""), end: String(s.end_date ?? "") };
};
const short = (r: Record<string, unknown>) => {
  const e = event(r);
  return {
    build_dtl_cd: r.build_dtl_cd, supp_cd: r.supp_cd, build_nm: r.build_nm, address: r.address, stage: r.supp_proc_step_nm, kind: r.bclass_nm, sale: r.supp_sclass,
    supply_households: r.house_supp_cnt, total_households: r.total_house_cnt, min_price: price(r.min_price), max_price: price(r.max_price), price_read: priceRead(r.min_price, r.max_price),
    announced: r.recruit_date || null, next_event: e.title || null, next_start: e.start || null, next_end: e.end || null, move_in: r.mvi_date || null,
  };
};
const plain = (v: unknown): string => String(v ?? "").replace(/\s/g, "").toLowerCase();
/** What people call several provinces at once: "수도권" found nothing, as no address has it. */
const GROUPS: Readonly<Record<string, string>> = { 수도권: "서울,경기,인천", 충청: "대전,세종,충북,충남", 충청도: "대전,세종,충북,충남", 충청권: "대전,세종,충북,충남", 전라도: "광주,전남,전북", 호남: "광주,전남,전북", 호남권: "광주,전남,전북", 경상도: "부산,대구,울산,경북,경남", 영남: "부산,대구,울산,경북,경남", 영남권: "부산,대구,울산,경북,경남", 부울경: "부산,울산,경남" };
/** Whether a pre-sale is in the place said: a province by its code, the rest by the words of the address. */
function inPlace(said: string): (r: Record<string, unknown>) => boolean {
  const many = said.split(/[,·]/).flatMap((x) => (GROUPS[x.trim()] ?? x).split(",")).map((x) => x.trim()).filter((x) => x !== "");
  if (many.length > 1) { const each = many.map(inPlace); return (r) => each.some((f) => f(r)); }
  const words = said.trim().split(/\s+/).filter((w) => w !== "" && w !== "전국"), code = words[0] !== undefined ? PROVINCE[bare(words[0])] : undefined;
  // 광주시 alone is the city of that name in 경기 as well: the province first, and 경기 광주시 says the other.
  const rest = code !== undefined ? words.slice(1) : words;
  return (r) => {
    const at = String(r.address ?? "").split(/\s+/);
    return (code === undefined || String(r.bubdong_code).startsWith(code)) && rest.every((w) => at.some((x) => x === w || (w.length > 1 && (x.slice(0, -1) === w || x.replace(/\d+가$/, "") === w))));
  };
}

const monthBefore = (m: string): string => new Date(Date.UTC(Number(m.slice(0, 4)), Number(m.slice(5)) - 2, 1)).toISOString().slice(0, 7).replace("-", "");
/** The days asked for; a month is its first to its last. */
interface Span { from: string; to: string; byDay: boolean }
interface Days { from: string; to: string; steps?: string }
const DAY = /^20\d{2}-(?:0[1-9]|1[0-2])-(?:0[1-9]|[12]\d|3[01])$/;
const SUBSCRIBES = /청약접수|특별공급|순위|모집공고|수시모집/, AFTER = /당첨자|계약|입주/, SCHEDULES_MOST = 15;
/**
 * The list names the next step only, so a 청약 of 12-31 to 01-06 stood under December alone, and one that was over under
 * no month. Of a pre-sale announced shortly before the month whose next step leaves it open, the whole schedule is read.
 */
async function alsoIn(ctx: ConnectorContext, rows: Array<Record<string, unknown>>, span: Span): Promise<{ rows: Array<Record<string, unknown>>; days: Map<unknown, Days>; left: string[] }> {
  const days = new Map<unknown, Days>(), found: Array<Record<string, unknown>> = [], left: string[] = [];
  const today = new Date(ctx.now() + 9 * 3_600_000).toISOString().slice(0, 10), early = new Date(Date.parse(`${span.from}T00:00:00Z`) - 45 * 86_400_000).toISOString().slice(0, 10);
  let asked = 0;
  // Those whose next step is a 청약 on these days first: of a week begun already fifteen others were read before two of its five.
  const sure = (r: Record<string, unknown>): boolean => { const e = event(r); return SUBSCRIBES.test(e.title) && e.start !== "" && e.start <= span.to && (e.end || e.start) >= span.from; };
  const plus = (day: string, n: number): string => new Date(Date.parse(`${day}T00:00:00Z`) + n * 86_400_000).toISOString().slice(0, 10);
  for (const r of [...rows].sort((x, y) => Number(sure(y)) - Number(sure(x)))) {
    const announced = String(r.recruit_date ?? ""), e = event(r);
    if (!/^\d{4}-\d\d-\d\d$/.test(announced) || announced < early || announced > span.to) continue;
    if (AFTER.test(e.title) && span.from > today) continue;   // the 청약 is over, and the days are still to come
    if (span.byDay && span.from >= today && e.start > span.to) continue;   // its next step is later than those days
    if (span.byDay && /계약/.test(e.title) && e.start !== "" && e.start < plus(span.from, 10)) continue;   // a 계약 comes ten days and more after the last 청약, so that was before these days
    if (asked >= SCHEDULES_MOST) { left.push(String(r.build_nm)); continue; }
    asked++;
    const env = await ctx.get("naverpresale", "/api/complex/schedule", { method: "POST", body: { build_dtl_cd: r.build_dtl_cd, supp_cd: r.supp_cd } });
    const result = env.ok && isRecord(env.data) ? env.data.result : undefined, list = isRecord(result) && Array.isArray(result.list) ? result.list.filter(isRecord) : undefined;
    if (list === undefined) { left.push(String(r.build_nm)); continue; }
    const steps = list.filter((x) => /접수|순위/.test(String(x.schdl_code)) && String(x.start_ymd) !== "").map((x) => [String(x.start_ymd), String(x.end_ymd || x.start_ymd), String(x.schdl_code)] as const).sort((x, y) => x[0].localeCompare(y[0]));
    if (steps.length === 0) continue;
    const from = steps[0]![0], to = steps.map((x) => x[1]).sort().at(-1)!, inside = steps.filter((x) => x[0] <= span.to && x[1] >= span.from);
    // By the month the whole of it counts; by the day only a day on which it takes applications.
    if (span.byDay ? inside.length > 0 : from <= span.to && to >= span.from) { found.push(r); days.set(r, { from, to, ...(span.byDay ? { steps: inside.map((x) => `${x[2].replace(/청약접수|접수/, "") || "청약"} ${x[0] === x[1] ? x[0].slice(5) : `${x[0].slice(5)}~${x[1].slice(5)}`}`).join(", ") } : {}) }); }
  }
  return { rows: found, days, left };
}

/**
 * The 아파트 of the official 청약홈 that Naver does not list. Of 28 notices of 경기 of November and December 2026 it lacked 11,
 * 공공분양 above all. 청약홈 tells the 시·도 only, so a smaller place cannot be asked for. Undefined: not asked, or no answer.
 */
async function atApplyhome(ctx: ConnectorContext, region: string, rows: readonly Record<string, unknown>[], span: Span | undefined): Promise<Array<Record<string, unknown>> | undefined> {
  const said = region.split(/[,，]/).map((r) => bare(r.trim())).flatMap((r) => (r === "수도권" ? ["서울", "경기", "인천"] : [r])), all = said.includes("전국");
  if (!all && !said.every((r) => PROVINCE[r] !== undefined)) return undefined;
  const today = new Date(ctx.now() + 9 * 3_600_000).toISOString().slice(0, 10), first = span?.from ?? today, last = span?.to ?? "9999", out: Array<Record<string, unknown>> = [];
  const months = { from: monthBefore(first.slice(0, 7)).replace(/^(\d{4})(\d\d)$/, "$1-$2"), to: (span === undefined || last.slice(0, 7) > today.slice(0, 7) ? today : last).slice(0, 7) }; if (months.from > months.to) return undefined;
  const dense = (x: unknown): string => String(x).replace(/\(.*?\)|[^가-힣A-Za-z0-9]|아파트|공공분양주택|공공분양|블록|BL|지구/g, ""), names = rows.map((r) => dense(r.build_nm)).filter((n) => n.length > 1);
  // 구리갈매역세권 S-1블록 우미 린 더 시그니처 is there without its block; 고덕엘리스트 A31 and A34 are two.
  const block = /[A-Za-z]+\d+/g, sameBut = (n: string, m: string): boolean => (n.search(block) < 0) !== (m.search(block) < 0) && n.replace(block, "").length >= 6 && n.replace(block, "") === m.replace(block, "");
  for (const r of all ? [undefined] : [...new Set(said)]) {
    const env = await ctx.use("applyhome_results", { ...(r !== undefined ? { region: r } : {}), ...months, size: 100 }).catch(() => undefined);
    if (env === undefined || !env.ok || !isRecord(env.data) || !Array.isArray(env.data.rows)) return undefined;
    for (const x of env.data.rows.filter(isRecord)) {
      const [from, to] = String(x.apply ?? "").split("~").map((d) => d.trim()), name = dense(x.name);
      if (!from || !to || from > last || to < first || names.some((n) => n.includes(name) || name.includes(n) || sameBut(n, name))) continue;
      out.push({ number: x.number, name: x.name, region: x.region, kind: x.kind, apply: x.apply, winners: x.winners });
    }
  }
  return out.sort((x, y) => String(x.apply).localeCompare(String(y.apply)));
}

const RANK_PAGES = 8;
/** The place of each pre-sale in Naver's own list of the popular ones (인기), read until `enough` of `wanted` have theirs: ten a page, every stage together. */
async function popularity(ctx: ConnectorContext, code: string, wanted: ReadonlySet<string>, enough: number): Promise<{ ranks: Map<string, number>; failed?: Envelope }> {
  const ranks = new Map<string, number>(); let n = 0, met = 0;
  for (let page = 1; page <= RANK_PAGES && met < enough; page++) {
    const env = await ctx.get("naverpresale", "/api/home/preSaleScheduleList", { method: "POST", body: { type: "hot", bubdong_code: code, page: String(page) } });
    const result = env.ok && isRecord(env.data) && isRecord(env.data.result) ? env.data.result : undefined;
    if (result === undefined || !Array.isArray(result.list)) return page === 1 ? { ranks, failed: env.ok ? { ...env, ok: false, cause: "upstream_error", error: "naverpresale answered without the list of popular pre-sales (the site may have changed its answer)." } : env } : { ranks };
    for (const r of result.list.filter(isRecord)) { const id = String(r.build_dtl_cd); n++; if (!ranks.has(id)) { ranks.set(id, n); if (wanted.has(id)) met++; } }
    if (result.has_next_page !== true && result.list.length < 10) break;
  }
  return { ranks };
}

async function scheduleList(args: Record<string, unknown>, ctx: ConnectorContext): Promise<Envelope> {
  const v = validateInput(INPUT, args);
  if (!v.ok) return { ok: false, cause: "bad_request", error: v.errors.join("; ") };
  const a = v.value as { region: string; stage?: string[]; month?: string; from?: string; to?: string; name?: string; kinds?: string[]; price_max?: number; households_min?: number; sort: string; size: number };
  const month = a.month === undefined ? undefined : /^(20\d{2})[-./]?(0[1-9]|1[0-2])/.exec(a.month);
  if (month === null) return { ok: false, cause: "bad_request", error: `month is YYYY-MM, such as 2027-01 (got ${a.month}). Nothing was sent.` };
  if (a.price_max !== undefined && a.price_max < 1_000_000) return { ok: false, cause: "bad_request", error: `price_max is in 원: for ${a.price_max}만원 give ${a.price_max * 10_000}. Nothing was sent.` };
  if (month !== undefined && a.from !== undefined || a.to !== undefined && a.from === undefined) return { ok: false, cause: "bad_request", error: "give month, or from and to (days, YYYY-MM-DD), not both. Nothing was sent." };
  a.to = a.from === undefined && a.to === undefined ? undefined : dayOfMonth(a.to ?? a.from, true, true); a.from = dayOfMonth(a.from, false);
  const last = a.to ?? a.from;
  if (a.from !== undefined && (!DAY.test(a.from) || !DAY.test(last!) || last! < a.from)) return { ok: false, cause: "bad_request", error: `from and to are days, YYYY-MM-DD, the earlier first (got ${a.from} to ${last}). Nothing was sent.` };
  const span: Span | undefined = a.from !== undefined ? { from: a.from, to: last!, byDay: true } : month !== undefined ? { from: `${month![1]}-${month![2]}-01`, to: `${month![1]}-${month![2]}-31`, byDay: false } : undefined;
  const { env, rows } = await everyOne(ctx);
  if (rows === undefined) return env;
  const named = rows.filter(inPlace(a.region)), divided = named.length === 0 ? formerlySaid(a.region) : undefined;
  const there = divided === undefined ? named : rows.filter((r) => divided.now.some((n) => inPlace(n)(r))), stages = a.stage ?? (a.name !== undefined ? STAGES : NOW), when = span?.from.slice(0, 7);
  const fits = there.filter((r) => {
    if (!stages.includes(String(r.supp_proc_step_nm))) return false;
    if (a.name !== undefined && !plain(r.build_nm).includes(plain(a.name))) return false;
    if (a.kinds !== undefined && !a.kinds.some((k) => String(r.bclass_nm) === k || (k === "아파트" && r.bclass_nm === "주상복합"))) return false;
    if (a.price_max !== undefined && !((price(r.min_price) ?? Infinity) <= a.price_max)) return false;
    if (a.households_min !== undefined && !(Number(r.total_house_cnt) >= a.households_min)) return false;
    return true;
  });
  const known = when === undefined ? fits : fits.filter((r) => {
    const e = event(r);
    if (span!.byDay) return false;   // its days are read from its schedule, below
    return (SUBSCRIBES.test(e.title) && e.start.slice(0, 7) <= when && (e.end || e.start).slice(0, 7) >= when) || (r.supp_proc_step_nm === "분양계획" && String(r.recruit_date ?? "").startsWith(when));
  });
  const more = when === undefined ? undefined : await alsoIn(ctx, fits.filter((r) => !known.includes(r) && r.supp_proc_step_nm !== "분양계획"), span!);
  const undated = when === undefined ? [] : fits.filter((r) => r.supp_proc_step_nm === "분양계획" && /^\d{4}-\d\d$/.test(String(r.recruit_date ?? "")) && String(r.recruit_date) < when).map((r) => `${String(r.build_nm)} (${String(r.recruit_date)})`);
  const kept = [...known, ...(more?.rows ?? [])].map((r) => ({ ...short(r), ...(more?.days.has(r) ? { subscription_from: more.days.get(r)!.from, subscription_to: more.days.get(r)!.to, ...(more.days.get(r)!.steps !== undefined ? { takes_applications: more.days.get(r)!.steps } : {}) } : {}) }));
  const next = (r: (typeof kept)[number]): string => String(r.next_start ?? r.announced ?? "9999");
  const by: Record<string, (x: (typeof kept)[number], y: (typeof kept)[number]) => number> = {
    newest: (x, y) => String(y.announced ?? "").localeCompare(String(x.announced ?? "")), date: (x, y) => next(x).localeCompare(next(y)),
    price_low: (x, y) => (x.min_price ?? Infinity) - (y.min_price ?? Infinity) || 0, price_high: (x, y) => (y.max_price ?? 0) - (x.max_price ?? 0), households: (x, y) => Number(y.total_households) - Number(x.total_households),
  };
  if (a.sort === "popular") {
    const codes = new Set(there.map((r) => String(r.bubdong_code ?? "").slice(0, 2))), one = [...codes][0], code = codes.size === 1 && /^\d\d$/.test(one!) ? `${one}00000000` : "0000000000";
    const { ranks, failed } = await popularity(ctx, code, new Set(kept.map((r) => String(r.build_dtl_cd))), Math.min(a.size, kept.length, 20)); if (failed !== undefined) return failed;
    const place = (r: (typeof kept)[number]): number => ranks.get(String(r.build_dtl_cd)) ?? Infinity;
    kept.sort((x, y) => place(x) - place(y) || 0); for (const r of kept) if (ranks.has(String(r.build_dtl_cd))) Object.assign(r, { popular_rank: place(r) });
  } else kept.sort(by[when !== undefined && a.sort === "newest" ? "date" : a.sort]!);   // the default is filled in before this
  const wantsNow = a.name === undefined && a.price_max === undefined && a.households_min === undefined && (a.kinds === undefined || a.kinds.includes("아파트")) && stages.some((s) => s === "청약중" || s === "분양중");
  const besides = wantsNow ? await atApplyhome(ctx, a.region, span === undefined ? there : kept, span) : undefined;
  const count = STAGES.map((s) => [s, there.filter((r) => r.supp_proc_step_nm === s).length] as const).filter(([, n]) => n > 0).map(([s, n]) => `${s} ${n}`).join(", ");
  return {
    ...env, data: { total: kept.length, rows: kept.slice(0, Math.max(1, a.size)), ...(besides !== undefined && besides.length > 0 ? { also_at_applyhome: besides } : {}) },
    note: [
      `${a.region}: ${there.length} pre-sales on the site (${count || "none"}); ${kept.length} meet the conditions${kept.length > a.size ? `, the first ${a.size} shown (size)` : ""}`,
      a.sort === "popular" ? "popular_rank is the place among all pre-sales Naver lists there, those already sold out included, by interest at Naver (it does not say how it counts); rows without it come after the ranked ones in no order" : undefined,
      divided !== undefined ? `${divided.error} Those of ${divided.now.length > 1 ? "all of these" : "it"} are listed` : undefined,
      "prices in 원, null while they are not announced; next_event is only the next step of each: naverpresale_schedule has all its dates, naverpresale_types the price of each type",
      span?.byDay ? `those that take applications on a day from ${span.from} to ${span.to}; takes_applications has the steps on these days (특별공급, 1순위, ...), and a 분양계획 has no day yet` : when !== undefined ? `${when}: 청약 dates in it, and 분양계획 meant for it (their day is not set yet)` : undefined,
      more !== undefined && more.left.length > 0 ? `the schedule of these was not read, so their 청약 can be in it too: ${more.left.join(", ")}` : undefined,
      undated.length > 0 ? `planned for an earlier month and still without a day here, so they can fall in ${when} too: ${undated.join(", ")}` : undefined,
      besides !== undefined ? (besides.length > 0 ? `also_at_applyhome: ${besides.length} more 아파트 of the official 청약홈 ${span === undefined ? "that Naver does not list, whose days to apply are today or still to come" : "with days to apply in it, which Naver does not list or has no day for"}: count them too. Prices of one: applyhome_results({"number": "<number>"})` : "the official 청약홈 has no other 아파트 for it") : wantsNow ? `Naver lacks many 공공분양 and some others: applyhome_open has every 청약 open now or soon, by 시·도, and applyhome_results({"region": "<시·도>"${when !== undefined ? `, "from": "${monthBefore(when).replace(/^(\d{4})(\d\d)$/, "$1-$2")}"` : ""}}) those of the last months` : undefined,
      there.length === 0 ? "no pre-sale has this place in its address: write it as an address does (성남시, 서초구, 경기 광주시)" : undefined,
    ].filter(Boolean).join("; "),
  };
}

/** Whether a search is for a place: the site's own search gives its pre-sales 20 at a time, without prices to order by. */
const isPlace = (q: string): boolean => PROVINCE[bare(q)] !== undefined || /^[가-힣 ]*[가-힣]{2,}(?:시|군|구|동|읍|면)$/.test(q);

export const naverpresale: ConnectorModule = {
  around: {
    types: async (run, args) => {
      const env = await run(args), result = isRecord(env.data) ? env.data.result : undefined;
      // Beside 청약홈 on 2026-12-29: 32 types of 4 pre-sales had the same homes and areas, and prices equal to its 최고가 or up to 6 % below.
      return env.ok && isRecord(result) && Array.isArray(result.list) ? { ...env, data: { ...(env.data as Record<string, unknown>), result: { ...result, list: result.list.map((r) => (isRecord(r) ? typeRead(r) : r)) } },
        note: [env.note, "분양가 is one price of each type as Naver has it; the 최고가 in the official 공고 (청약홈) can be a few percent higher, as it goes by the floor"].filter(Boolean).join("; ") } : env;
    },
    detail: async (run, args) => {
      const env = await run(args), result = isRecord(env.data) ? env.data.result : undefined;
      return env.ok && isRecord(result) ? { ...env, data: { ...(env.data as Record<string, unknown>), result: { price_read: priceRead(result.min_price, result.max_price), ...result } } } : env;
    },
    // The site wants the 동 and the kind of the pre-sale too: they are in its detail.
    nearby: async (run, args, ctx) => {
      if (args.bubdong_code !== undefined && args.bclass !== undefined) return run(args);
      const env = await ctx.get("naverpresale", "/api/complex/detail", { method: "POST", body: { build_dtl_cd: args.build_dtl_cd, supp_cd: args.supp_cd } }), d = isRecord(env.data) ? env.data.result : undefined;
      if (!env.ok) return env;
      return isRecord(d) && d.bubdong_code !== undefined ? run({ ...args, bubdong_code: args.bubdong_code ?? String(d.bubdong_code), bclass: args.bclass ?? String(d.bclass) }) : { ...env, ok: false, cause: "bad_request", error: "naverpresale has no pre-sale with this build_dtl_cd and supp_cd: naverpresale_search finds them." };
    },
    // The site takes the corners as text; as numbers it answers 400. Its zoom is fixed: from 12 down (the whole city) and
    // from 20 up it answered an empty list, and 13 gives all of a box however large.
    map: async (run, args, ctx) => {
      const box = ["west", "east", "south", "north"].map((k) => Number(args[k]));
      if (box.some((x) => !Number.isFinite(x))) return run(args);
      return ctx.get("naverpresale", "/api/map/complex", { method: "POST", body: { ...ALL, top: String(box[0]), bottom: String(box[1]), right: String(box[2]), left: String(box[3]), zoom: "13" } });
    },
    // The site's search finds nothing under some whole names (서초롯데캐슬아트팰리스): the list of all has it.
    search: async (run, args, ctx) => {
      const env = await run(args), result = env.ok && isRecord(env.data) ? env.data.result : undefined;
      const place = String(args.query ?? "").trim();
      const more = isRecord(result) && result.hasNextPage === true && Array.isArray(result.list) ? `NOT all: ${result.list.length} of ${String(result.totalCount)}. page: ${Number(args.page ?? 0) + 1} gives the next` : undefined;
      if (isRecord(result) && Array.isArray(result.list) && result.list.length > 0 && isPlace(place)) {
        return { ...env, note: [env.note, more, `all pre-sales of ${place} with stage, prices and dates, cheapest first, in one call: naverpresale_schedule_list({"region": "${place}", "sort": "price_low"})`].filter(Boolean).join("; ") };
      }
      if (!isRecord(result) || !Array.isArray(result.list) || result.list.length > 0 || typeof args.query !== "string" || Number(args.page ?? 0) > 0) return more === undefined ? env : { ...env, note: [env.note, more].filter(Boolean).join("; ") };
      const all = await everyOne(ctx), said = plain(args.query).replace(/아파트$/, "");
      const found = said.length < 2 ? [] : (all.rows ?? []).filter((r) => plain(r.build_nm).includes(said) || plain(`${String(r.address)}${String(r.build_nm)}`).includes(said));
      if (found.length === 0) return { ...env, note: [env.note, `nothing under "${args.query}": try a part of the name, or naverpresale_schedule_list({"region": "<시 or 구>"}) for all of a place`].filter(Boolean).join("; ") };
      return { ...env, data: { ...env.data as object, result: { hasNextPage: false, totalCount: found.length, list: found.slice(0, 20).map(short) } }, note: "the site's own search had nothing under this name; these are from its list of all pre-sales (build_dtl_cd and supp_cd for the other tools)" };
    },
  },
  tools: {
    schedule_list: {
      description: "Pre-sales (분양) of the country or a place, by stage, month of the 청약, name, price: \"1월에 청약하는 경기도 아파트\" is one call, {region: \"경기\", month: \"2027-01\", kinds: [\"아파트\"]}; \"이번 주 수도권 청약\" {region: \"수도권\", from: \"2026-12-28\", to: \"2027-01-03\"}; \"서울 분양 중인 아파트\" {region: \"서울\", stage: [\"청약중\", \"분양중\"]}; \"요즘 인기 있는 분양 단지\" {sort: \"popular\"}. {total, rows}: build_dtl_cd and supp_cd (for detail, schedule, types), name, address, stage, households, min/max price (원), next date.",
      input: INPUT, effect: "read", handler: scheduleList,
    },
  },
};
