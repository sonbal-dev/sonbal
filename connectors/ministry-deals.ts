// The apartment contracts of the ministry (국토교통부 실거래가) for connectors that hold another site's figures against them:
// Asil's records come late, and 호갱노노 calls renewed leases 역전세. Cancelled contracts are left out.
import type { ConnectorContext } from "../src/connectors/api.js";
import { isRecord } from "../src/core/util.js";

export interface Deal { date: string; name: string; /** 법정동 */ dong: string; /** The lot, "168-1". */ jibun?: string; m2: number; floor: number; /** 만원: the price, or the deposit. */ won: number; rent: number; /** 신규 or 갱신, where it is told. */ kind: string; /** The deposit before a renewal. */ from: number | null; /** 직거래: between the parties, as a rule within a family. */ direct?: boolean }
const PATH = { sale: "/1613000/RTMSDataSvcAptTrade/getRTMSDataSvcAptTrade", rent: "/1613000/RTMSDataSvcAptRent/getRTMSDataSvcAptRent", villaRent: "/1613000/RTMSDataSvcRHRent/getRTMSDataSvcRHRent", villaSale: "/1613000/RTMSDataSvcRHTrade2/getRTMSDataSvcRHTrade2", officetelSale: "/1613000/RTMSDataSvcOffiTrade/getRTMSDataSvcOffiTrade", right: "/1613000/RTMSDataSvcSilvTrade/getRTMSDataSvcSilvTrade" } as const;
const PAGES = 6, AT_ONCE = 4;
const n = (x: unknown): number => Number(String(x ?? "").replace(/[,\s]/g, "")) || 0, two = (x: unknown): string => String(x ?? "").padStart(2, "0");

/** The contracts of a 시군구 (five digits) in some months (YYYYMM); undefined where they cannot be read, or not all. */
export async function dealsOf(ctx: ConnectorContext, kind: keyof typeof PATH, code: string, months: string[]): Promise<Deal[] | undefined> {
  if (!ctx.usable("datagokr")) return undefined;
  const all: Deal[] = []; let failed = false;
  const month = async (m: string): Promise<void> => {
    for (let page = 1, got = 0; page <= PAGES && !failed; page++) {
      const env = await ctx.get("datagokr", PATH[kind], { params: { _type: "json", LAWD_CD: code, DEAL_YMD: m, numOfRows: "1000", pageNo: String(page) } });
      const r = env.ok && isRecord(env.data) && isRecord(env.data.response) ? env.data.response.body : undefined;
      if (!isRecord(r)) { failed = true; return; }
      const item = isRecord(r.items) ? r.items.item : undefined, list = (Array.isArray(item) ? item : [item]).filter(isRecord); got += list.length;
      for (const x of list) if (String(x.cdealType ?? "").trim() !== "O") all.push({ date: `${String(x.dealYear)}-${two(x.dealMonth)}-${two(x.dealDay)}`, name: String(x.aptNm ?? x.mhouseNm ?? x.offiNm ?? ""), dong: String(x.umdNm ?? "").trim(), jibun: String(x.jibun ?? "").trim(), m2: n(x.excluUseAr), floor: n(x.floor), won: n(kind === "rent" || kind === "villaRent" ? x.deposit : x.dealAmount), rent: n(x.monthlyRent), kind: String(x.contractType ?? "").trim(), from: n(x.preDeposit) || null, ...(x.dealingGbn === "직거래" ? { direct: true } : {}) });
      if (list.length === 0 || got >= Number(r.totalCount ?? 0)) return;
    }
  };
  for (let i = 0; i < months.length && !failed; i += AT_ONCE) await Promise.all(months.slice(i, i + AT_ONCE).map(month));
  return failed ? undefined : all;
}

/** The most lists of a month read to tell 분양권 from homes: a year of a 시 with five 구 (창원시). */
const RIGHT_LISTS = 65;
const sameName = (s: string): string => s.replace(/아파트/g, "").replace(/[^가-힣A-Za-z0-9]/g, "").toUpperCase();
/**
 * How many 분양권 and 입주권 of each complex (by its very name and its 동) were sold in these days. Rankings of 아실 and 네이버 count them
 * as trades of 아파트 without a word: the most traded of 평택 in 2026-12 was a complex nobody lived in. Undefined where not all was read.
 */
export async function rightsSold(ctx: ConnectorContext, complexes: ReadonlyArray<{ name: string; where: string }>, codes: readonly string[], months: string[], from: string, to: string): Promise<number[] | undefined> {
  if (complexes.length === 0 || codes.length * months.length > RIGHT_LISTS || !codes.every((c) => /^\d{5}$/.test(c))) return undefined;
  const sold: Deal[] = []; for (const c of codes) { const l = await dealsOf(ctx, "right", c, months); if (l === undefined) return undefined; sold.push(...l); }
  const inDays = sold.filter((d) => d.date >= from && d.date <= to);
  return complexes.map((x) => { const name = sameName(x.name), at = x.where.split(" "); return inDays.filter((d) => sameName(d.name) === name && at.includes(d.dong.split(" ")[0]!)).length; });
}
/** The five digits the ministry's lists go by. 세종 is a province without 구: the sites give it as 36 or 3600000000, and nothing of it was looked up. */
export const districtCode = (code: string): string => (/^36/.test(code) ? "36110" : code.slice(0, 5));
/**
 * Marks in a list of single trades (records, rises, falls) those of a complex whose 분양권 or 입주권 were sold in the last four months, and
 * gives the words for it: 진위역서희스타힐스더파크뷰, "up 49.6 %" at 아실 in 2026-12, was 분양권 of a building site.
 */
export async function markRights(ctx: ConnectorContext, rows: Array<Record<string, unknown>>, name: string, where: string, codes: readonly string[]): Promise<string[]> {
  if (rows.length === 0) return [];
  const at = new Date(ctx.now() + 9 * 3_600_000), today = at.toISOString().slice(0, 10), months = Array.from({ length: at.getUTCDate() <= 15 ? 5 : 4 }, (_, i) => new Date(Date.UTC(at.getUTCFullYear(), at.getUTCMonth() - i, 1)).toISOString().slice(0, 7));
  const sold = await rightsSold(ctx, rows.map((r) => ({ name: String(r[name]), where: String(r[where]) })), [...new Set(codes)], months.map((m) => m.replace("-", "")), `${months.at(-1)!}-01`, today);
  if (sold === undefined) return ["trades of 분양권 and 입주권 of complexes not moved into yet can be among them, not marked here (ask for one 구 or 시, and they are)"];
  let any = false; rows.forEach((r, i) => { if (sold[i]! > 0) { r.presale_rights = sold[i]!; any = true; } });
  return any ? ["presale_rights: a complex of which so many 분양권 or 입주권 were sold in the last four months (the ministry's records): not moved into yet or only just, so the trade is as a rule of such a right. Say so, and do not tell it as the rise, fall or record of a finished home"] : [];
}
/** What an answer says of them. */
export const rightsNote = (marks: readonly number[] | undefined, region: string): string => marks === undefined
  ? `sales of 분양권 and 입주권 of complexes not moved into yet are among them, unmarked here: before calling a new one the most traded 아파트, ask for one 구 or 시 of it, or datagokr_home_deals({"region": "<구 or 시>", "home": "presale_right"})`
  : marks.some((x) => x > 0) ? `presale_rights: so many of the trades were 분양권 or 입주권 of a complex not moved into yet, not finished homes (by the ministry's records, cancelled ones left out); tell the two apart, and name the most traded of the others too. Every one: datagokr_home_deals({"region": "${region}", "home": "presale_right"})` : "none of them has 분양권 among its trades";

/** One sale to hold against the ministry: its day (or its month, YYYY-MM), the price in 만원, and the m² of the land (빌라, 오피스텔: 전용면적), where known. */
export interface Sale { kind: "land" | "house" | "building" | "factory" | "villa" | "officetel" | "apt"; code: string; date: string; won: number; m2: number | null; /** Its 동, or 면 and 리, as the ministry writes it: "전민동", "대곶면 약암리". */ dong?: string; /** Its lot: "464-1", "산 12". */ lot?: string }
const SALE_PATH = { land: "RTMSDataSvcLandTrade", house: "RTMSDataSvcSHTrade", building: "RTMSDataSvcNrgTrade", factory: "RTMSDataSvcInduTrade", villa: "RTMSDataSvcRHTrade2", officetel: "RTMSDataSvcOffiTrade", apt: "RTMSDataSvcAptTrade" } as const;
const SALE_AREA = { land: "dealArea", house: "plottageAr", building: "plottageAr", factory: "plottageAr", villa: "excluUseAr", officetel: "excluUseAr", apt: "excluUseAr" } as const;
/** What the ministry tells of a sale found there; only what every contract of that month, price and size has in common. */
export interface Fact { day?: string; /** The 단지 or building, where the ministry names one. */ name?: string; jimok?: string; zone?: string; use?: string; direct?: boolean; /** 지분: a part of the lot was sold. */ share?: boolean; /** Its size at the ministry. */ m2?: number }
/** Whether the ministry's jibun is this lot. It writes "2**" for 226 and 214-3 alike where it hides the lot (land, houses, whole buildings), "산3*" on a hill. */
const isLot = (jibun: string, lot: string): boolean => {
  const said = jibun.replace(/\s/g, ""), own = lot.replace(/\s/g, ""), main = own.split("-")[0]!;
  return said.includes("*") ? said.length === main.length && [...said].every((c, i) => c === "*" || c === main[i]) : said === own;
};
/**
 * Of the contracts of a district with one month, price and size, those of the lot. 48,000 for 84 m² was paid in several complexes of 유성구 in a
 * month, so the sale kept no name or day, and a cancelled one passed for standing beside another's. A complex on many lots can have
 * another number here than there: then those of its 동.
 */
function ofLot<T extends { dong: string; jibun: string }>(same: T[], s: Sale): T[] {
  if (s.lot === undefined || same.length === 0) return same;
  const at = same.filter((t) => t.jibun !== "" && isLot(t.jibun, s.lot!)), here = s.dong === undefined ? [] : same.filter((t) => t.dong === s.dong || t.dong === ""), both = at.filter((t) => here.includes(t));
  return both.length > 0 ? both : s.dong === undefined ? (at.length > 0 ? at : same) : here;
}
/** The most lists of a month read for one answer. */
const SALE_LISTS = 39;
/**
 * The day on which each sale was cancelled (해제), or undefined for one that stands or is not known. 밸류맵 keeps some
 * cancelled sales without a word: 4 of 215 in four 동 looked at on 2026-12-30; 디스코 5 of the 1,653 lots of land of 양평군 of 2026. `checked` is false where the
 * ministry's lists could not be read, or were too many.
 */
export async function cancelledSales(ctx: ConnectorContext, sales: readonly Sale[]): Promise<{ checked: boolean; days: Array<string | undefined>; facts: Array<Fact | undefined> }> {
  const none = { checked: false, days: sales.map(() => undefined), facts: sales.map(() => undefined) };
  // The ministry tells of cancelled contracts from February 2020 on.
  const lists = [...new Set(sales.filter((s) => s.date >= "2020-02").map((s) => `${s.kind} ${s.code} ${s.date.slice(0, 7).replace("-", "")}`))];
  if (lists.length === 0) return { ...none, checked: true };
  if (!ctx.usable("datagokr") || lists.length > SALE_LISTS) return none;
  const told: Array<Omit<Sale, "dong" | "lot"> & { dong: string; jibun: string; cancelled?: string; fact: Fact }> = [], word = (x: unknown): string | undefined => String(x ?? "").trim() || undefined; let failed = false;
  const read = async (l: string): Promise<void> => {
    const [kind, code, month] = l.split(" ") as [Sale["kind"], string, string], name = SALE_PATH[kind];
    for (let page = 1, got = 0; page <= PAGES && !failed; page++) {
      const env = await ctx.get("datagokr", `/1613000/${name}/get${name}`, { params: { _type: "json", LAWD_CD: code, DEAL_YMD: month, numOfRows: "1000", pageNo: String(page) } });
      const r = env.ok && isRecord(env.data) && isRecord(env.data.response) ? env.data.response.body : undefined;
      if (!isRecord(r)) { failed = true; return; }
      const item = isRecord(r.items) ? r.items.item : undefined, list = (Array.isArray(item) ? item : [item]).filter(isRecord); got += list.length;
      for (const x of list) { const day = String(x.cdealDay ?? "").trim(); told.push({ kind, code, date: `${String(x.dealYear)}-${two(x.dealMonth)}-${two(x.dealDay)}`, won: n(x.dealAmount), m2: n(x[SALE_AREA[kind]]) || null, dong: String(x.umdNm ?? "").trim(), jibun: String(x.jibun ?? "").trim(), fact: { name: word(x.aptNm ?? x.mhouseNm ?? x.offiNm), jimok: word(x.jimok), zone: word(x.landUse), use: word(x.buildingUse), direct: x.dealingGbn === "직거래", share: word(x.shareDealingType) === "지분" }, ...(String(x.cdealType ?? "").trim() === "O" ? { cancelled: /^\d{2}\.\d{2}\.\d{2}$/.test(day) ? `20${day.replaceAll(".", "-")}` : "yes" } : {}) }); }
      if (list.length === 0 || got >= Number(r.totalCount ?? 0)) return;
    }
  };
  for (let i = 0; i < lists.length && !failed; i += AT_ONCE) await Promise.all(lists.slice(i, i + AT_ONCE).map(read));
  if (failed) return none;
  const by = new Map<string, typeof told>(); for (const t of told) { const k = `${t.kind} ${t.code} ${t.won}`; by.set(k, [...(by.get(k) ?? []), t]); }
  const like = sales.map((s) => ofLot((by.get(`${s.kind} ${s.code} ${s.won}`) ?? []).filter((t) => t.date.startsWith(s.date) && (t.m2 === null || s.m2 === null || Math.abs(t.m2 - s.m2) <= 1)), s));
  const all = <T>(l: T[]): T | undefined => (l.length > 0 && l.every((x) => x === l[0]) ? l[0] : undefined);
  // One that was cancelled and signed again the same day at the same price stands.
  return { checked: true, days: like.map((same) => (same.length > 0 && same.every((t) => t.cancelled !== undefined) ? same[0]!.cancelled : undefined)),
    facts: like.map((same) => (same.length === 0 ? undefined : { m2: all(same.map((t) => t.m2 ?? undefined)), day: all(same.map((t) => t.date)), name: all(same.map((t) => t.fact.name)), jimok: all(same.map((t) => t.fact.jimok)), zone: all(same.map((t) => t.fact.zone)), use: all(same.map((t) => t.fact.use)), direct: all(same.map((t) => t.fact.direct)), share: all(same.map((t) => t.fact.share)) })) };
}
