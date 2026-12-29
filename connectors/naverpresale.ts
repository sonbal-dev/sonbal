// naverpresale_schedule_list: pre-sales by place, stage, name and month of the subscription. The site's own list comes 20
// at a time in one order, so "which apartments of 경기 take subscriptions in January" was answered from the first 20 of
// 364 and missed one. The address behind its map gives every pre-sale of the country in one request (986 on 2026-12-29),
// each with its stage and its next date; the conditions are applied here.
import { validateInput } from "../src/connectors/input.js";
import type { ConnectorContext, ConnectorModule } from "../src/connectors/api.js";
import type { InputField } from "../src/connectors/schema.js";
import type { Envelope } from "../src/core/types.js";
import { isRecord } from "../src/core/util.js";

const STAGES = ["분양계획", "청약중", "분양중", "미분양", "임대모집", "입주예정"];
const NOW = STAGES.slice(0, 3);
/** The first two digits of a province's 법정동코드; Gwangju and Jeonnam are one since 2026-07-01. */
const PROVINCE: Readonly<Record<string, string>> = {
  서울: "11", 광주: "12", 전남: "12", 전라남: "12", 전남광주: "12", 부산: "26", 대구: "27", 인천: "28", 대전: "30", 울산: "31", 세종: "36", 경기: "41", 충북: "43", 충청북: "43", 충남: "44", 충청남: "44",
  경북: "47", 경상북: "47", 경남: "48", 경상남: "48", 제주: "50", 강원: "51", 전북: "52", 전라북: "52",
};
const bare = (s: string): string => s.replace(/(?:통합특별|특별자치|특별|광역)?[시도]$/, "");
const INPUT: Record<string, InputField> = {
  region: { type: "string", default: "전국", description: "By name: 전국, a province (서울, 경기), or a 시, 구, 동 (성남시, 경기 광주시, 서초구)" },
  stage: { type: "array", items: { type: "string", enum: STAGES }, words: { 분양예정: "분양계획", 예정: "분양계획", 청약: "청약중", 임대: "임대모집", 입주: "입주예정" }, description: "Left out: 분양계획 (planned), 청약중 and 분양중; with name, every stage" },
  month: { type: "string", description: "YYYY-MM: whose 청약 is in that month (or planned for it)" },
  name: { type: "string", description: "Part of the name, e.g. 롯데캐슬" },
  kinds: { type: "array", items: { type: "string", enum: ["아파트", "오피스텔", "도시형생활주택", "상가/업무"] }, words: { 상가: "상가/업무" }, description: "Left out: all. 아파트 includes 주상복합" },
  price_max: { type: "integer", description: "The cheapest home of the pre-sale at most, in 원 (600000000 = 6억)" },
  households_min: { type: "integer", description: "세대수 of the whole complex at least" },
  sort: { type: "string", default: "newest", enum: ["newest", "date", "price_low", "price_high", "households"], words: { LATEST: "newest", 최신순: "newest", 일정순: "date", PRICE_ASC: "price_low", 낮은가격순: "price_low", PRICE_DESC: "price_high", 높은가격순: "price_high", HOUSE_DESC: "households", 세대수순: "households" }, description: "newest announcement first; date: by the next date (so with month)" },
  size: { type: "integer", default: 30, max: 300, description: "How many" },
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
const event = (r: Record<string, unknown>): { title: string; start: string; end: string } => {
  const s = isRecord(r.schdl_info) ? r.schdl_info : {};
  return { title: String(s.schdl_title ?? ""), start: String(s.start_date ?? ""), end: String(s.end_date ?? "") };
};
const short = (r: Record<string, unknown>) => {
  const e = event(r);
  return {
    build_dtl_cd: r.build_dtl_cd, supp_cd: r.supp_cd, build_nm: r.build_nm, address: r.address, stage: r.supp_proc_step_nm, kind: r.bclass_nm, sale: r.supp_sclass,
    supply_households: r.house_supp_cnt, total_households: r.total_house_cnt, min_price: price(r.min_price), max_price: price(r.max_price),
    announced: r.recruit_date || null, next_event: e.title || null, next_start: e.start || null, next_end: e.end || null, move_in: r.mvi_date || null,
  };
};
const plain = (v: unknown): string => String(v ?? "").replace(/\s/g, "").toLowerCase();
/** Whether a pre-sale is in the place said: a province by its code, the rest by the words of the address. */
function inPlace(said: string): (r: Record<string, unknown>) => boolean {
  const words = said.trim().split(/\s+/).filter((w) => w !== "" && w !== "전국"), code = words[0] !== undefined ? PROVINCE[bare(words[0])] : undefined;
  // 광주시 alone is the city of that name in 경기 as well: the province first, and 경기 광주시 says the other.
  const rest = code !== undefined ? words.slice(1) : words;
  return (r) => {
    const at = String(r.address ?? "").split(/\s+/);
    return (code === undefined || String(r.bubdong_code).startsWith(code)) && rest.every((w) => at.some((x) => x === w || (w.length > 1 && (x.slice(0, -1) === w || x.replace(/\d+가$/, "") === w))));
  };
}

async function scheduleList(args: Record<string, unknown>, ctx: ConnectorContext): Promise<Envelope> {
  const v = validateInput(INPUT, args);
  if (!v.ok) return { ok: false, cause: "bad_request", error: v.errors.join("; ") };
  const a = v.value as { region: string; stage?: string[]; month?: string; name?: string; kinds?: string[]; price_max?: number; households_min?: number; sort: string; size: number };
  const month = a.month === undefined ? undefined : /^(20\d{2})[-./]?(0[1-9]|1[0-2])/.exec(a.month);
  if (month === null) return { ok: false, cause: "bad_request", error: `month is YYYY-MM, such as 2027-01 (got ${a.month}). Nothing was sent.` };
  if (a.price_max !== undefined && a.price_max < 1_000_000) return { ok: false, cause: "bad_request", error: `price_max is in 원: for ${a.price_max}만원 give ${a.price_max * 10_000}. Nothing was sent.` };
  const { env, rows } = await everyOne(ctx);
  if (rows === undefined) return env;
  const place = inPlace(a.region), there = rows.filter(place), stages = a.stage ?? (a.name !== undefined ? STAGES : NOW), when = month !== undefined ? `${month![1]}-${month![2]}` : undefined;
  const kept = there.filter((r) => {
    const e = event(r);
    if (!stages.includes(String(r.supp_proc_step_nm))) return false;
    if (a.name !== undefined && !plain(r.build_nm).includes(plain(a.name))) return false;
    if (a.kinds !== undefined && !a.kinds.some((k) => String(r.bclass_nm) === k || (k === "아파트" && r.bclass_nm === "주상복합"))) return false;
    if (a.price_max !== undefined && !((price(r.min_price) ?? Infinity) <= a.price_max)) return false;
    if (a.households_min !== undefined && !(Number(r.total_house_cnt) >= a.households_min)) return false;
    if (when === undefined) return true;
    const subscribes = /청약|특별공급|모집공고|순위/.test(e.title) && e.start.slice(0, 7) <= when && (e.end || e.start).slice(0, 7) >= when;
    return subscribes || (r.supp_proc_step_nm === "분양계획" && String(r.recruit_date ?? "").startsWith(when));
  }).map(short);
  const next = (r: (typeof kept)[number]): string => String(r.next_start ?? r.announced ?? "9999");
  const by: Record<string, (x: (typeof kept)[number], y: (typeof kept)[number]) => number> = {
    newest: (x, y) => String(y.announced ?? "").localeCompare(String(x.announced ?? "")), date: (x, y) => next(x).localeCompare(next(y)),
    price_low: (x, y) => (x.min_price ?? Infinity) - (y.min_price ?? Infinity) || 0, price_high: (x, y) => (y.max_price ?? 0) - (x.max_price ?? 0), households: (x, y) => Number(y.total_households) - Number(x.total_households),
  };
  kept.sort(by[when !== undefined && a.sort === "newest" ? "date" : a.sort]!);   // the default is filled in before this
  const count = STAGES.map((s) => [s, there.filter((r) => r.supp_proc_step_nm === s).length] as const).filter(([, n]) => n > 0).map(([s, n]) => `${s} ${n}`).join(", ");
  return {
    ...env, data: { total: kept.length, rows: kept.slice(0, Math.max(1, a.size)) },
    note: [
      `${a.region}: ${there.length} pre-sales on the site (${count || "none"}); ${kept.length} meet the conditions${kept.length > a.size ? `, the first ${a.size} shown (size)` : ""}`,
      "prices in 원, null while they are not announced; next_event is only the next step of each: naverpresale_schedule has all its dates, naverpresale_types the price of each type",
      when !== undefined ? `${when}: 청약 dates in it, and 분양계획 meant for it (their day is not set yet)` : undefined,
      there.length === 0 ? "no pre-sale has this place in its address: write it as an address does (성남시, 서초구, 경기 광주시)" : undefined,
    ].filter(Boolean).join("; "),
  };
}

/** Whether a search is for a place: the site's own search gives its pre-sales 20 at a time, without prices to order by. */
const isPlace = (q: string): boolean => PROVINCE[bare(q)] !== undefined || /^[가-힣 ]*[가-힣]{2,}(?:시|군|구|동|읍|면)$/.test(q);

export const naverpresale: ConnectorModule = {
  around: {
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
    // The site's search finds nothing under a whole name (서초롯데캐슬아트팰리스): the list of all has it.
    search: async (run, args, ctx) => {
      const env = await run(args), result = env.ok && isRecord(env.data) ? env.data.result : undefined;
      const place = String(args.query ?? "").trim();
      if (isRecord(result) && Array.isArray(result.list) && result.list.length > 0 && isPlace(place)) {
        return { ...env, note: [env.note, `all pre-sales of ${place} with stage, prices and dates, cheapest first, in one call: naverpresale_schedule_list({"region": "${place}", "sort": "price_low"})`].filter(Boolean).join("; ") };
      }
      if (!isRecord(result) || !Array.isArray(result.list) || result.list.length > 0 || typeof args.query !== "string" || Number(args.page ?? 1) > 1) return env;
      const all = await everyOne(ctx), said = plain(args.query).replace(/아파트$/, "");
      const found = said.length < 2 ? [] : (all.rows ?? []).filter((r) => plain(r.build_nm).includes(said) || plain(`${String(r.address)}${String(r.build_nm)}`).includes(said));
      if (found.length === 0) return { ...env, note: [env.note, `nothing under "${args.query}": try a part of the name, or naverpresale_schedule_list({"region": "<시 or 구>"}) for all of a place`].filter(Boolean).join("; ") };
      return { ...env, data: { ...env.data as object, result: { hasNextPage: false, totalCount: found.length, list: found.slice(0, 20).map(short) } }, note: "the site's own search had nothing under this name; these are from its list of all pre-sales (build_dtl_cd and supp_cd for the other tools)" };
    },
  },
  tools: {
    schedule_list: {
      description: "Pre-sales (분양) of the country or a place, by stage, month of the 청약, name, price: \"1월에 청약하는 경기도 아파트\" is one call, {region: \"경기\", month: \"2027-01\", kinds: [\"아파트\"]}; \"서울 분양 중인 아파트\" {region: \"서울\", stage: [\"청약중\", \"분양중\"]}. {total, rows}: build_dtl_cd and supp_cd (for detail, schedule, types), name, address, stage, households, min/max price (원), next date.",
      input: INPUT, effect: "read", handler: scheduleList,
    },
  },
};
