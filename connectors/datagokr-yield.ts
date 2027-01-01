// "Which officetel gives the most rent for its price": no tool had it, and 아실 divides the mean of all rents by the mean
// of all sale prices since 2015, so what doubled in price looks like 12.6% (풍림아이원2차, 2026-12-31).
import { oneSpelling } from "../src/core/where.js";
import { dongApart, inDong } from "./datagokr-regions.js";
import type { ConnectorContext } from "../src/connectors/api.js";
import { validateInput } from "../src/connectors/input.js";
import type { InputField } from "../src/connectors/schema.js";
import type { Envelope } from "../src/core/types.js";
import { districtsOf, middle, monthsBack } from "./datagokr-moves.js";

type Obj = Record<string, unknown>;
const obj = (v: unknown): Obj | undefined => (typeof v === "object" && v !== null && !Array.isArray(v) ? (v as Obj) : undefined);
const won = (v: unknown): number => Number(String(v ?? "").replace(/[,\s]/g, "")) || 0, text = (v: unknown): string => String(v ?? "").trim();
const SERVICES = { 오피스텔: ["RTMSDataSvcOffiTrade", "RTMSDataSvcOffiRent", "offiNm"], 아파트: ["RTMSDataSvcAptTrade", "RTMSDataSvcAptRent", "aptNm"] } as const;
/** A deposit over this share of the price is a 전세 with a little rent, whose yield says nothing of a 월세. */
const DEPOSIT_SHARE = 0.5;
const ROWS = 1000, MOST_PLACES = 5, AT_ONCE = 6;
export const RENT_YIELD: Record<string, InputField> = {
  region: { type: "string", required: true, description: "A district (서울 관악구), a city, or up to 5 districts with commas (서울 관악구, 금천구, 구로구)" },
  home: { type: "string", default: "오피스텔", enum: ["오피스텔", "아파트"], description: "오피스텔 or 아파트" },
  dong: { type: "string", description: "Only this 동, 읍 or 면: \"봉천동\"; several with commas" },
  name: { type: "string", description: "Only buildings with this in the name" },
  price_max: { type: "integer", description: "Sale price at most, 만원" },
  price_min: { type: "integer", description: "Sale price at least, 만원" },
  area_from: { type: "number", description: "Exclusive area (전용면적) at least, m²" },
  area_to: { type: "number", description: "Exclusive area at most, m²" },
  months: { type: "integer", default: 12, max: 24, description: "Contracts of the last so many months" },
  min_contracts: { type: "integer", default: 2, max: 20, description: "Sales, and 월세 contracts, a size needs" },
  size: { type: "integer", default: 20, max: 200, description: "How many" },
};

export async function rentYield(args: Obj, ctx: ConnectorContext): Promise<Envelope> {
  const v = validateInput(RENT_YIELD, dongApart(args)); if (!v.ok) return { ok: false, cause: "bad_request", error: v.errors.join("; ") };
  const a = v.value as { region: string; home: keyof typeof SERVICES; dong?: string; name?: string; price_max?: number; price_min?: number; area_from?: number; area_to?: number; months: number; min_contracts: number; size: number };
  const inWon = (["price_max", "price_min"] as const).find((k) => (a[k] ?? 0) >= 10_000_000);
  if (inWon !== undefined) return { ok: false, cause: "bad_request", error: `${inWon} is in 만원: for ${a[inWon]}원 give ${Math.round(a[inWon]! / 10_000)}. Nothing was read.` };
  const places = districtsOf(a.region, MOST_PLACES); if (!Array.isArray(places)) return places;
  const months = monthsBack(ctx.now(), a.months), [sale, rent, field] = SERVICES[a.home], dense = (s: string): string => oneSpelling(s.toLowerCase()).replace(/\s/g, "");
  let last: Envelope | undefined, failed: Envelope | undefined; const skipped = { direct: 0, renewed: 0, public: 0, jeonse_like: 0 }, filed = new Set<string>();
  const homes = new Map<string, { name: string; district: string; dong: string; area_m2: number; built: string; sales: number[]; rents: Array<{ deposit: number; rent: number }> }>();
  const read = async (place: { code: string; name: string }, m: string, service: string): Promise<void> => {
    for (let page = 1, seen = 0; failed === undefined; page++) {
      const env = await ctx.get("datagokr", `/1613000/${service}/get${service}`, { params: { _type: "json", LAWD_CD: place.code, DEAL_YMD: m, numOfRows: String(ROWS), pageNo: String(page) } });
      if (!env.ok) { failed ??= env; return; } last = env;
      const body = obj(obj(obj(env.data)?.response)?.body), item = obj(body?.items)?.item, list = Array.isArray(item) ? item as Obj[] : obj(item) !== undefined ? [obj(item)!] : [];
      for (const r of list) {
        const size = Number(r.excluUseAr), dong = text(r.umdNm), name = text(r[field]); if (text(r.cdealType) !== "" || size < (a.area_from ?? 0) || size > (a.area_to ?? Infinity)) continue;
        if (a.dong !== undefined && !inDong(dong, a.dong)) continue;
        if (a.name !== undefined && !dense(name).includes(dense(a.name))) continue;
        const key = [place.code, dong, text(r.jibun), name, Math.floor(size)].join("|"), home = homes.get(key) ?? { name, district: place.name, dong, area_m2: Math.floor(size), built: text(r.buildYear), sales: [], rents: [] };
        if (service === sale) { if (text(r.dealingGbn) === "직거래") { skipped.direct++; continue; } if (won(r.dealAmount) > 0) home.sales.push(won(r.dealAmount)); }
        else {
          const deposit = won(r.deposit), monthly = won(r.monthlyRent); if (monthly <= 0) continue;
          if (text(r.contractType) === "갱신") { skipped.renewed++; continue; }
          if (deposit % 100 !== 0) { skipped.public++; continue; }
          const same = [key, m, text(r.floor), size, deposit, monthly].join("|"); if (filed.has(same)) continue; filed.add(same);
          home.rents.push({ deposit, rent: monthly });
        }
        homes.set(key, home);
      }
      seen += list.length; if (list.length === 0 || seen >= Number(body?.totalCount ?? 0)) return;
    }
  };
  const jobs = places.flatMap((p) => months.flatMap((m) => [sale, rent].map((s) => () => read(p, m, s))));
  for (let i = 0; i < jobs.length && failed === undefined; i += AT_ONCE) await Promise.all(jobs.slice(i, i + AT_ONCE).map((job) => job()));
  if (failed !== undefined || last === undefined) return failed ?? { ok: false, cause: "upstream_error", error: "data.go.kr gave no answer." };
  const one = (n: number): number => Math.round(n * 100) / 100;
  const rows = [...homes.values()].flatMap((h) => {
    if (h.sales.length < a.min_contracts) return []; const price = middle(h.sales); if (price < (a.price_min ?? 0) || price > (a.price_max ?? Infinity)) return [];
    const lets = h.rents.filter((r) => r.deposit <= price * DEPOSIT_SHARE); skipped.jeonse_like += h.rents.length - lets.length; if (lets.length < a.min_contracts) return [];
    const yields = lets.map((r) => (r.rent * 12) / (price - r.deposit)).sort((x, y) => x - y), h2 = yields.length >> 1;
    return [{ name: h.name, ...(places.length > 1 ? { district: h.district } : {}), dong: h.dong, area_m2: h.area_m2, built: h.built, yield_percent: one((yields.length % 2 === 1 ? yields[h2]! : (yields[h2 - 1]! + yields[h2]!) / 2) * 100), "price_만원": price, "deposit_만원": middle(lets.map((r) => r.deposit)), "rent_만원": middle(lets.map((r) => r.rent)), sales: h.sales.length, lets: lets.length }];
  }).sort((x, y) => y.yield_percent - x.yield_percent);
  const mid = rows.length > 0 ? rows[rows.length >> 1]!.yield_percent : null;
  return { ...last, params: { region: a.region, home: a.home, from: months[0], to: months.at(-1) }, data: { total: rows.length, median_yield_percent: mid, rows: rows.slice(0, a.size) }, note: [
    `월세 수익률 of ${a.home} in ${a.region} from the ministry's contracts of ${months[0]} to ${months.at(-1)}, by building and whole m² of 전용면적: a year's rent over the median 매매 price less the deposit, worked out for each 월세 contract, and the median of these; deposit_만원 and rent_만원 are medians of their own, so a yield from them comes out up to about half a point apart: give yield_percent, and with a table of these numbers tell the user that it is the middle of the contracts, or your own table looks wrong to them. Before tax on buying (오피스텔 4.6%), 관리비, repairs, empty months and income tax: say so`,
    rows.length === 0 ? `no size has ${a.min_contracts} sales and ${a.min_contracts} 월세 contracts: more months, or min_contracts: 1` : "a high yield is often an old or far building whose price does not rise, or few contracts: say how many there were",
    ...(a.home === "오피스텔" ? ['the official average of a 시·도 or of 서울 by quarter of the city, month by month (한국부동산원; most officetels do not sell twice a year, and those are only there): rone_data({"table": "T245503133561624", "cycle": "MM", "start": "<YYYYMM>", "end": "<YYYYMM>"})'] : []),
    `left out: ${skipped.direct} 직거래, ${skipped.renewed} renewals, ${skipped.public} with an odd deposit (public rental), ${skipped.jeonse_like} with a deposit over half the price`,
  ].join(". ") };
}
