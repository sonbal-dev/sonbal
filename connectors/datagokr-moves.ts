// "Which apartment fell most this year": Naver ranks by the last trade against the one before, KB by the last month, Asil
// by the last week or month. Asked for a year, a model read six months of contracts and picked the complexes by eye.
import type { ConnectorContext } from "../src/connectors/api.js";
import { validateInput } from "../src/connectors/input.js";
import type { InputField } from "../src/connectors/schema.js";
import type { Envelope } from "../src/core/types.js";
import { formerlySaid, REGIONS, regionsNamed, replaced, dongApart, dongIn, inDong, placesApart } from "./datagokr-regions.js";

type Obj = Record<string, unknown>;
const obj = (v: unknown): Obj | undefined => (typeof v === "object" && v !== null && !Array.isArray(v) ? (v as Obj) : undefined);
const bad = (error: string, next_steps?: string[]): Envelope => ({ ok: false, cause: "bad_request", error, ...(next_steps ? { next_steps } : {}) });

export const APT_MOVES: Record<string, InputField> = {
  region: { type: "string", required: true, description: "A district (서울 노원구, 울산 남구), a city (세종, 성남시, 울산) or 서울: at most 25 districts; with a 동, only that one (대구 수성구 범어동)" },
  dong: { type: "string", description: "Only this 동, 읍 or 면: \"범어동\"; several of the 구 with commas: \"판교동, 백현동\"" },
  by: { type: "string", default: "risen", enum: ["risen", "fallen"], words: { 상승: "risen", 오른: "risen", 하락: "fallen", 떨어진: "fallen", 내린: "fallen" }, description: "risen: the largest rise in % first; fallen" },
  kind: { type: "string", default: "sale", enum: ["sale", "jeonse"], words: { 매매: "sale", 전세: "jeonse" }, description: "sale 매매; jeonse 전세 (new contracts only: a 갱신 may rise 5% at most)" },
  from: { type: "string", pattern: "^\\d{6}$", description: "First month of the period, YYYYMM: this year is <year>01. Left out: a year before to" },
  to: { type: "string", pattern: "^\\d{6}$", description: "Last month, YYYYMM. Left out: this month, or until the 15th the month before" },
  months: { type: "integer", default: 3, max: 6, description: "How many months at each end are put together: the first 3 against the last 3" },
  area_from: { type: "number", description: "Exclusive area (전용면적) at least, m²: people's 25평 is 56 to 60, 34평 is 82 to 86" },
  area_to: { type: "number", description: "Exclusive area at most, m²" },
  min_trades: { type: "integer", default: 2, max: 20, description: "Contracts a size needs at each end; 1 compares single contracts" },
  size: { type: "integer", default: 20, max: 200, description: "How many" },
};
const SERVICE = { sale: "RTMSDataSvcAptTrade", jeonse: "RTMSDataSvcAptRent" } as const;
/** 서울, 2026: the largest "rises" in 전세 were a 1.45억 let of a home worth 6억, and public rental (장기전세) beside homes let on the market. */
const LOW_DEPOSIT = 0.6;
const ROWS = 1000, MOST_PLACES = 25, AT_ONCE = 6;
const won = (v: unknown): number => Number(String(v ?? "").replace(/[,\s]/g, "")) || 0, text = (v: unknown): string => String(v ?? "").trim();
export const middle = (l: readonly number[]): number => { const s = [...l].sort((a, b) => a - b), h = s.length >> 1; return s.length % 2 === 1 ? s[h]! : Math.round((s[h - 1]! + s[h]!) / 2); };
/** Months counted from year 0, to step back and forth. */
const count = (m: string): number => Number(m.slice(0, 4)) * 12 + Number(m.slice(4)) - 1, month = (n: number): string => String(Math.floor(n / 12) * 100 + (n % 12) + 1);

/** The districts a name or a code stands for, or why it cannot be read in one call. */
export function districtsOf(said: string, most: number): Array<(typeof REGIONS)[number]> | Envelope {
  // "서울 종로구, 서울 중구, 용산구" was one unknown name, five times in a row: each is read, the later ones in the 시·도 of the first.
  const each = said.split(/\s*[,，、]\s*/).map((x) => x.trim()).filter(Boolean);
  if (each.length > 1) {
    const front = /^(\S+)\s+\S/.exec(each[0]!)?.[1], all = new Map<string, (typeof REGIONS)[number]>();
    for (const one of each) {
      const near = front !== undefined && !/\s/.test(one) ? districtsOf(`${front} ${one}`, most) : undefined, got = Array.isArray(near) ? near : districtsOf(one, most);
      if (!Array.isArray(got)) return got; for (const r of got) all.set(r.code, r);
    }
    return all.size > most ? bad(`"${said.trim()}" is ${all.size} districts; one call reads at most ${most}.`, [`Give ${most} of them a call.`]) : [...all.values()];
  }
  const asked = said.trim(), code = /^(\d{5})(?:\d{5})?$/.exec(asked)?.[1];
  const places = code === undefined ? regionsNamed(asked) : REGIONS.some((r) => r.code === code) ? REGIONS.filter((r) => r.code === code) : replaced(code);
  if (places.length === 0) {
    const old = formerlySaid(asked);
    return old !== undefined ? bad(old.error, [`Call again with region: ${old.now.map((n) => `"${n}"`).join(", then ")}.`]) : bad(`No place is called "${asked}".`, [...(dongIn(asked) !== undefined ? [`region: "${dongIn(asked)!.region}", for ${dongIn(asked)!.dong} of it`] : []), "Give a district with its city (서울 마포구) or a city (울산, 수원시)."]);
  }
  const apart = placesApart(asked, places); if (apart.length > 0) return bad(`"${asked}" is the name of ${apart.length} places: ${apart.join(", ")}.`, apart.map((n) => `region: "${n}"`));
  if (places.length > most) return bad(`"${asked}" is ${places.length} districts; one call reads at most ${most}.`, ["Give one city or district of it.", 'All of a 도 or of Korea by the average of its 시군구 is naverland_region_trend or kbland_region_price.']);
  return [...places];
}
/** Contracts are reported within 30 days, so a month has few until its middle: on 1 January the "last three months" of 애월읍 had 40 sales, a minute before 77. */
const barelyBegun = (now: number): boolean => new Date(now + 9 * 3_600_000).getUTCDate() <= 15;
/** The first month when none is given: three months with the last one, and one more while this month has hardly any contracts. */
export const threeBack = (to: string, now: number): string => month(count(to) - (barelyBegun(now) && to === monthsBack(now, 1)[0] ? 3 : 2));
/** The last so many months, YYYYMM, this one in Korea the last. */
export const monthsBack = (now: number, n: number): string[] => { const to = count(new Date(now + 9 * 3_600_000).toISOString().slice(0, 7).replace("-", "")); return Array.from({ length: n }, (_, i) => month(to - n + 1 + i)); };
/** The same with one more while this month has hardly any contracts: "the last six months" on 1 January were five. */
export const fullMonths = (now: number, n: number): string[] => monthsBack(now, n + (barelyBegun(now) ? 1 : 0));

export async function aptMoves(args: Obj, ctx: ConnectorContext): Promise<Envelope> {
  const v = validateInput(APT_MOVES, dongApart(args)); if (!v.ok) return bad(v.errors.join("; "));
  const a = v.value as { region: string; dong?: string; by: "risen" | "fallen"; kind: "sale" | "jeonse"; from?: string; to?: string; months: number; area_from?: number; area_to?: number; min_trades: number; size: number };
  const asked = a.region.trim(), places = districtsOf(asked, MOST_PLACES); if (!Array.isArray(places)) return places;
  const now = new Date(ctx.now() + 9 * 3_600_000).toISOString().slice(0, 7).replace("-", ""), to = a.to === undefined && barelyBegun(ctx.now()) ? month(count(now) - 1) : a.to === undefined || a.to > now ? now : a.to, from = a.from ?? month(count(to) - 11), span = Math.max(1, a.months);
  if ([from, to].some((m) => Number(m.slice(4)) < 1 || Number(m.slice(4)) > 12) || count(from) > count(to)) return bad(`from (${from}) must be a month (YYYYMM) not after to (${to}).`);
  if (count(to) - count(from) + 1 < span * 2) return bad(`${from} to ${to} is too short to set its first ${span} months against its last ${span}.`, [`Call again with an earlier from or with months: ${Math.max(1, Math.floor((count(to) - count(from) + 1) / 2))}.`, "For the last month against the one before: asil_price_moves."]);
  const ends = { before: Array.from({ length: span }, (_, i) => month(count(from) + i)), now: Array.from({ length: span }, (_, i) => month(count(to) - span + 1 + i)) };
  const dong = a.dong?.trim() || undefined, elsewhere = new Set<string>(); let last: Envelope | undefined, failed: Envelope | undefined;
  const homes = new Map<string, { name: string; dong: string; district: string; area_m2: number; built: string; before: number[]; now: number[] }>(), skipped = { direct: 0, renewed: 0, twice: 0, low: 0, public: 0 }, filed = new Set<string>();
  const read = async (place: (typeof places)[number], m: string, end: "before" | "now"): Promise<void> => {
    for (let page = 1, seen = 0; failed === undefined; page++) {
      const env = await ctx.get("datagokr", `/1613000/${SERVICE[a.kind]}/get${SERVICE[a.kind]}`, { params: { _type: "json", LAWD_CD: place.code, DEAL_YMD: m, numOfRows: String(ROWS), pageNo: String(page) } });
      if (!env.ok) { failed ??= env; return; }
      last = env;
      const body = obj(obj(obj(env.data)?.response)?.body), item = obj(body?.items)?.item, list = Array.isArray(item) ? item as Obj[] : obj(item) !== undefined ? [obj(item)!] : [];
      for (const r of list) {
        const size = Number(r.excluUseAr); if (text(r.cdealType) !== "" || size < (a.area_from ?? 0) || size > (a.area_to ?? Infinity)) continue;
        if (dong !== undefined && !inDong(text(r.umdNm), dong)) { elsewhere.add(text(r.umdNm)); continue; }
        if (a.kind === "jeonse" && won(r.monthlyRent) > 0) continue;
        if (a.kind === "sale" && text(r.dealingGbn) === "직거래") { skipped.direct++; continue; }
        if (a.kind === "jeonse" && text(r.contractType) === "갱신") { skipped.renewed++; continue; }
        const price = won(a.kind === "sale" ? r.dealAmount : r.deposit); if (price <= 0) continue;
        // 84.59 and 84.96 of one complex are one size to people.
        const key = [place.code, text(r.umdNm), text(r.jibun), text(r.aptNm), Math.floor(size)].join("|");
        // 6억 5,598만: of the new 전세 of five districts (2026-10, 11) those not in whole 100만 were let by a public body, dozens at one deposit.
        if (a.kind === "jeonse" && price % 100 !== 0) { skipped.public++; continue; }
        // One 전세 is often filed twice or three times, days apart, once without its kind of contract.
        if (a.kind === "jeonse") { const same = [key, m, text(r.floor), size, price].join("|"); if (filed.has(same)) { skipped.twice++; continue; } filed.add(same); }
        const home = homes.get(key) ?? { name: text(r.aptNm), dong: text(r.umdNm), district: place.name, area_m2: Math.floor(size), built: text(r.buildYear), before: [], now: [] };
        home[end].push(price); homes.set(key, home);
      }
      seen += list.length;
      if (list.length === 0 || seen >= Number(body?.totalCount ?? 0)) return;
    }
  };
  const jobs = places.flatMap((p) => (["before", "now"] as const).flatMap((end) => ends[end].map((m) => () => read(p, m, end))));
  for (let i = 0; i < jobs.length && failed === undefined; i += AT_ONCE) await Promise.all(jobs.slice(i, i + AT_ONCE).map((job) => job()));
  if (failed !== undefined || last === undefined) return failed ?? { ok: false, cause: "upstream_error", error: "data.go.kr gave no answer." };
  if (a.kind === "jeonse") for (const h of homes.values()) {
    const least = LOW_DEPOSIT * Math.max(...h.before, ...h.now), had = h.before.length + h.now.length;
    h.before = h.before.filter((p) => p >= least); h.now = h.now.filter((p) => p >= least); skipped.low += had - h.before.length - h.now.length;
  }
  const enough = [...homes.values()].filter((h) => h.before.length >= a.min_trades && h.now.length >= a.min_trades);
  const rows = enough.map((h) => {
    const was = middle(h.before), is = middle(h.now);
    return { name: h.name, ...(places.length > 1 ? { district: h.district } : {}), dong: h.dong, area_m2: h.area_m2, built: h.built, before_man_won: was, before_contracts: h.before.length, now_man_won: is, now_contracts: h.now.length, change_man_won: is - was, change_percent: Math.round((is / was - 1) * 1000) / 10 };
  }).sort((x, y) => (a.by === "risen" ? y.change_percent - x.change_percent : x.change_percent - y.change_percent));
  const moved = rows.filter((r) => (a.by === "risen" ? r.change_percent > 0 : r.change_percent < 0)), said = (l: string[]): string => (l.length === 1 ? l[0]! : `${l[0]} to ${l.at(-1)}`);
  const notes = [...(dong !== undefined ? [homes.size > 0 ? `only ${dong}` : `no such contract in "${dong}"; there are contracts in: ${[...elsewhere].sort().join(", ") || "none"}`] : []), `the median ${a.kind === "sale" ? "매매" : "전세"} price of ${said(ends.before)} (before) and of ${said(ends.now)} (now), by complex and whole m² of 전용면적, in 만원. ${rows.length} sizes have at least ${a.min_trades} contracts at each end, ${moved.length} of them ${a.by === "risen" ? "rose" : "fell"}${moved.length > a.size ? `, the first ${a.size} shown (size)` : ""}; ${homes.size - enough.length} sizes with fewer are left out (min_trades)`,
    "few contracts of other floors and buildings move a median, so say how many there were",
    ...(skipped.direct > 0 ? [`${skipped.direct} 직거래 (sold without an agent, often within a family) are left out`] : []), ...(skipped.renewed > 0 ? [`${skipped.renewed} renewals (갱신) are left out`] : []), ...(skipped.twice > 0 ? [`${skipped.twice} filed again (same month, floor and deposit) are counted once`] : []),
    ...(skipped.public > 0 ? [`${skipped.public} with a deposit not in whole 100만원, such as 65598, are left out: nearly all public rental (장기전세, 공무원임대)`] : []),
    ...(skipped.low > 0 ? [`${skipped.low} with a deposit under ${LOW_DEPOSIT * 100}% of the highest of the same size are left out: public rental, family or a mistake`] : []),
    ...(to === now ? ["contracts are reported within 30 days, so the last month will still grow"] : [])];
  return { ...last, params: { region: asked, ...(dong !== undefined ? { dong } : {}), by: a.by, kind: a.kind, from, to }, data: { total: moved.length, rows: moved.slice(0, Math.max(1, a.size)) }, note: notes.join("; ") };
}
